/**
 * Gutricious Emitter - Custom network layer for Gutricious backend
 * 
 * Replaces Snowplow's collector endpoint with Gutricious API.
 * Features:
 * - sendBeacon for unload reliability
 * - fetch with keepalive for standard events
 * - LocalStorage queue for offline support
 * - Dead Letter Logic (4xx drop, 5xx retry)
 * - Schema mapping from Snowplow to Gutricious
 */

import { Payload } from '../payload';
import {
    enqueue,
    loadQueue,
    sendEvent,
    flushQueue as flushOfflineQueue,
    flushWithBeacon,
    GutricousEvent
} from './offline_queue';

// Injected by build (Rollup DefinePlugin)
declare const TRACKER_VERSION: string;

export interface GutricousEmitterConfig {
    workspaceId: string;
    collectorUrl?: string;
    debug?: boolean;
    onEventDropped?: (event: GutricousEvent, reason: string) => void;
}

const DEFAULT_COLLECTOR_URL = 'https://api.gutricious.com/v1/track';

/**
 * Get library version (build-time injection with fallback)
 */
function getLibraryVersion(): string {
    try {
        return `gutricious-js/${TRACKER_VERSION}`;
    } catch {
        return 'gutricious-js/unknown';
    }
}

/**
 * Generate UUID v4
 */
function generateUUID(): string {
    if (typeof crypto !== 'undefined' && crypto.randomUUID) {
        return crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        const v = c === 'x' ? r : (r & 0x3) | 0x8;
        return v.toString(16);
    });
}

/**
 * Get or create anonymous ID (persisted)
 */
function getAnonymousId(): string {
    const KEY = 'gutricious_anonymous_id';
    let id = localStorage.getItem(KEY);
    if (!id) {
        id = generateUUID();
        localStorage.setItem(KEY, id);
    }
    return id;
}

/**
 * Get or create session ID (30 min timeout)
 */
function getSessionId(): string {
    const KEY = 'gutricious_session';
    const TIMEOUT = 30 * 60 * 1000;

    let session: { id: string; lastActivity: number } | null = null;
    try {
        session = JSON.parse(localStorage.getItem(KEY) || 'null');
    } catch { }

    const now = Date.now();
    if (!session || now - session.lastActivity > TIMEOUT) {
        session = { id: generateUUID(), lastActivity: now };
    } else {
        session.lastActivity = now;
    }

    localStorage.setItem(KEY, JSON.stringify(session));
    return session.id;
}

/**
 * Map Snowplow event code to Gutricious event type
 */
function mapEventType(snowplowCode: string): string {
    const map: Record<string, string> = {
        'pv': 'page_view',
        'pp': 'page_ping',
        'ue': 'custom_event',
        'se': 'structured_event',
        'tr': 'transaction',
        'ti': 'transaction_item'
    };
    return map[snowplowCode] || snowplowCode;
}

/**
 * Map Snowplow Payload to Gutricious Event
 */
export function mapPayloadToGutricious(
    payload: Payload,
    config: GutricousEmitterConfig
): GutricousEvent {
    const data = payload as Record<string, any>;

    return {
        workspace_id: config.workspaceId,
        event_id: data.eid || generateUUID(),
        timestamp: data.dtm ? parseInt(data.dtm, 10) : Date.now(),
        event_type: mapEventType(data.e || 'unknown'),
        source: 'web',
        anonymous_id: data.duid || getAnonymousId(),
        session_id: data.sid || getSessionId(),
        user_id: data.uid || undefined,
        properties_json: JSON.stringify({
            // Snowplow structured event fields
            category: data.se_ca,
            action: data.se_ac,
            label: data.se_la,
            property: data.se_pr,
            value: data.se_va ? parseFloat(data.se_va) : undefined,
            // Unstructured event data
            ...(data.ue_pr ? { unstructured: JSON.parse(data.ue_pr) } : {}),
            // Page fields
            page_title: data.page,
            page_url: data.url,
        }),
        context_json: JSON.stringify({
            user_agent: navigator.userAgent,
            language: navigator.language,
            screen_width: data.res ? parseInt(data.res.split('x')[0], 10) : screen.width,
            screen_height: data.res ? parseInt(data.res.split('x')[1], 10) : screen.height,
            viewport_width: data.vp ? parseInt(data.vp.split('x')[0], 10) : window.innerWidth,
            viewport_height: data.vp ? parseInt(data.vp.split('x')[1], 10) : window.innerHeight,
            timezone: data.tz,
            color_depth: data.cd ? parseInt(data.cd, 10) : screen.colorDepth,
            // Contexts from Snowplow
            ...(data.co ? { contexts: JSON.parse(data.co) } : {}),
        }),
        url: data.url || window.location.href,
        referrer: data.refr || document.referrer,
        library: getLibraryVersion(),
        campaign_id: undefined, // Can be extracted from UTM params if needed
    };
}

/**
 * Create Gutricious Emitter
 */
export function newGutricousEmitter(config: GutricousEmitterConfig) {
    if (!config.workspaceId) {
        throw new Error('Gutricious: workspaceId is required');
    }

    const collectorUrl = config.collectorUrl || DEFAULT_COLLECTOR_URL;
    let isUnloading = false;

    // Register unload handler
    if (typeof window !== 'undefined') {
        window.addEventListener('beforeunload', () => {
            isUnloading = true;
            flushWithBeacon(collectorUrl);
        });

        window.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                flushWithBeacon(collectorUrl);
            }
        });

        // Retry queue when coming online
        window.addEventListener('online', () => {
            flushOfflineQueue(collectorUrl);
        });

        // Periodic flush (every 30s if tab visible)
        setInterval(() => {
            if (document.visibilityState === 'visible') {
                const queue = loadQueue();
                if (queue.length > 0) {
                    flushOfflineQueue(collectorUrl);
                }
            }
        }, 30000);
    }

    return {
        /**
         * Send a Snowplow payload through Gutricious
         */
        async input(payload: Payload): Promise<void> {
            const event = mapPayloadToGutricious(payload, config);

            // Queue first for reliability
            enqueue(event);

            if (config.debug) {
                console.log('[Gutricious] Event queued:', event.event_type);
            }

            // If unloading, use beacon
            if (isUnloading) {
                await sendEvent(event, collectorUrl, { useBeacon: true });
                return;
            }

            // Try to send immediately
            await sendEvent(event, collectorUrl);
        },

        /**
         * Flush all queued events
         */
        async flush(): Promise<void> {
            await flushOfflineQueue(collectorUrl);
        },

        /**
         * Set collector URL
         */
        setCollectorUrl(url: string): void {
            // Note: This would need state management for dynamic URL
            console.warn('[Gutricious] setCollectorUrl not yet implemented');
        },
    };
}
