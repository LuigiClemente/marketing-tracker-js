/**
 * @gutricious/browser-tracker v1.0.0
 * 
 * High-performance analytics tracker with:
 * - Offline LocalStorage queue
 * - sendBeacon for page unload reliability
 * - Dead Letter Logic (4xx = drop, 5xx = retry)
 * - Storage Quota Safety Valve
 * - Activity Monitor (Heartbeat/Time on Page)
 * - Identity Management
 * - Command Listener (Server-driven UI)
 */

// Version injected by Rollup at build time
declare const TRACKER_VERSION: string | undefined;

// ============================================================================
// Types
// ============================================================================

export interface GutricousConfig {
    /** Required: Your Gutricious workspace ID */
    workspaceId: string;

    /** 
     * Collector URL 
     * @default 'https://api.gutricious.com/v1/track'
     */
    collectorUrl?: string;

    /** Enable debug logging */
    debug?: boolean;

    /** Heartbeat interval in seconds (0 to disable) 
     * @default 30
     */
    heartbeatInterval?: number;

    /** Callback when an event is dropped (4xx error or max retries) */
    onEventDropped?: (event: GutricousEvent, reason: string) => void;
}

export interface GutricousEvent {
    workspace_id: string;
    event_id: string;
    timestamp: number;
    event_type: string;
    source: 'web' | 'ios' | 'android';
    anonymous_id: string;
    session_id?: string;
    user_id?: string;
    properties_json: string;
    context_json: string;
    url: string;
    referrer: string;
    library: string;
    campaign_id?: string;
}

export interface Command {
    type: string;
    payload: Record<string, unknown>;
}

export type CommandHandler = (command: Command) => void;

// ============================================================================
// Constants
// ============================================================================

const QUEUE_KEY = 'gutricious_event_queue';
const ANONYMOUS_ID_KEY = 'gutricious_anonymous_id';
const SESSION_KEY = 'gutricious_session';
const USER_ID_KEY = 'gutricious_user_id';
const SESSION_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
const MAX_QUEUE_SIZE = 1000;
const DROP_COUNT_ON_QUOTA = 50;
const DEFAULT_COLLECTOR_URL = 'https://api.gutricious.com/v1/track';
const ACTIVITY_TIMEOUT_MS = 5 * 60 * 1000; // 5 minutes

// ============================================================================
// State
// ============================================================================

let _config: GutricousConfig | null = null;
let _userId: string | null = null;
let _isTrackingActivity = false;
let _lastActivityTime = Date.now();
let _heartbeatInterval: ReturnType<typeof setInterval> | null = null;
const _commandListeners: CommandHandler[] = [];

// ============================================================================
// Utilities
// ============================================================================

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

function getLibraryVersion(): string {
    try {
        return `gutricious-js/${TRACKER_VERSION || '1.0.0'}`;
    } catch {
        return 'gutricious-js/1.0.0';
    }
}

// ============================================================================
// Identity Management
// ============================================================================

function getOrCreateAnonymousId(): string {
    let id = localStorage.getItem(ANONYMOUS_ID_KEY);
    if (!id) {
        id = generateUUID();
        localStorage.setItem(ANONYMOUS_ID_KEY, id);
    }
    return id;
}

function getOrCreateSessionId(): string {
    let session: { id: string; lastActivity: number } | null = null;
    try {
        session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
    } catch { /* empty */ }

    const now = Date.now();
    if (!session || now - session.lastActivity > SESSION_TIMEOUT_MS) {
        session = { id: generateUUID(), lastActivity: now };
    } else {
        session.lastActivity = now;
    }

    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    return session.id;
}

// ============================================================================
// Activity Monitor (Heartbeat)
// ============================================================================

function setupActivityTracking(heartbeatDelay = 30): void {
    if (_isTrackingActivity || typeof document === 'undefined') return;
    _isTrackingActivity = true;

    // Listen for user activity signals
    const activityEvents = ['mousedown', 'keydown', 'scroll', 'touchstart', 'mousemove'];
    activityEvents.forEach(event => {
        document.addEventListener(event, () => {
            _lastActivityTime = Date.now();
        }, { passive: true });
    });

    // Heartbeat ping loop
    _heartbeatInterval = setInterval(() => {
        const now = Date.now();
        const isActive = (now - _lastActivityTime) < ACTIVITY_TIMEOUT_MS;
        const isVisible = document.visibilityState === 'visible';

        if (isActive && isVisible) {
            track('page_ping', {
                time_on_page: Math.floor(performance.now() / 1000),
                is_active: true
            });
        }
    }, heartbeatDelay * 1000);
}

function stopActivityTracking(): void {
    if (_heartbeatInterval) {
        clearInterval(_heartbeatInterval);
        _heartbeatInterval = null;
    }
    _isTrackingActivity = false;
}

// ============================================================================
// Queue Management (with Diamond Polish)
// ============================================================================

function loadQueue(): GutricousEvent[] {
    try {
        return JSON.parse(localStorage.getItem(QUEUE_KEY) || '[]');
    } catch {
        return [];
    }
}

function saveQueue(queue: GutricousEvent[]): void {
    if (queue.length > MAX_QUEUE_SIZE) {
        queue = queue.slice(-MAX_QUEUE_SIZE);
    }

    try {
        localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    } catch (e: unknown) {
        const error = e as { name?: string; code?: number };
        if (error.name === 'QuotaExceededError' || error.code === 22) {
            console.warn(`[Gutricious] Storage quota exceeded, dropping oldest ${DROP_COUNT_ON_QUOTA} events`);
            queue = queue.slice(DROP_COUNT_ON_QUOTA);
            try {
                localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
            } catch {
                localStorage.removeItem(QUEUE_KEY);
            }
        }
    }
}

function enqueueEvent(event: GutricousEvent): void {
    const queue = loadQueue();
    queue.push(event);
    saveQueue(queue);
}

function dequeueEvent(eventId: string): void {
    const updated = loadQueue().filter(e => e.event_id !== eventId);
    saveQueue(updated);
}

// ============================================================================
// Event Building
// ============================================================================

function buildEvent(eventType: string, properties: Record<string, unknown> = {}): GutricousEvent {
    if (!_config) {
        throw new Error('Gutricious: Must call init() before tracking events');
    }

    return {
        workspace_id: _config.workspaceId,
        event_id: generateUUID(),
        timestamp: Date.now(),
        event_type: eventType,
        source: 'web',
        anonymous_id: getOrCreateAnonymousId(),
        session_id: getOrCreateSessionId(),
        user_id: _userId || undefined,
        properties_json: JSON.stringify(properties),
        context_json: JSON.stringify({
            user_agent: navigator.userAgent,
            language: navigator.language,
            screen_width: screen.width,
            screen_height: screen.height,
            viewport_width: window.innerWidth,
            viewport_height: window.innerHeight,
            timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
            page_title: document.title,
        }),
        url: window.location.href,
        referrer: document.referrer,
        library: getLibraryVersion(),
    };
}

// ============================================================================
// Command Processing
// ============================================================================

function processCommands(commands: Command[]): void {
    if (!commands || !Array.isArray(commands)) return;

    commands.forEach(cmd => {
        if (_config?.debug) {
            console.log('[Gutricious] Received command:', cmd);
        }
        _commandListeners.forEach(listener => {
            try {
                listener(cmd);
            } catch (e) {
                console.error('[Gutricious] Command handler error:', e);
            }
        });
    });
}

// ============================================================================
// Network Layer (with Commands and Diamond Polish)
// ============================================================================

interface IngestResponse {
    success: boolean;
    commands?: Command[];
}

async function sendEvent(event: GutricousEvent, useBeacon = false): Promise<boolean> {
    const url = _config?.collectorUrl || DEFAULT_COLLECTOR_URL;
    const payload = JSON.stringify(event);

    // Use sendBeacon for unload (can't read response)
    if (useBeacon && navigator.sendBeacon) {
        return navigator.sendBeacon(url, payload);
    }

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true,
        });

        if (response.ok) {
            // Process commands from response
            try {
                const data: IngestResponse = await response.json();
                if (data.commands) {
                    processCommands(data.commands);
                }
            } catch {
                // Response might not be JSON, that's OK
            }
            return true;
        }

        // 4xx = DROP immediately (Poison Pill Defense)
        if (response.status >= 400 && response.status < 500) {
            console.error(`[Gutricious] Event dropped: HTTP ${response.status}`);
            _config?.onEventDropped?.(event, `HTTP ${response.status}`);
            return true; // Remove from queue
        }

        // 5xx = retry later
        return false;
    } catch {
        return false;
    }
}

async function flushQueueInternal(): Promise<number> {
    const queue = loadQueue();
    const remaining: GutricousEvent[] = [];
    let sentCount = 0;

    for (const event of queue) {
        const sent = await sendEvent(event);
        if (sent) {
            sentCount++;
        } else {
            remaining.push(event);
        }
    }

    saveQueue(remaining);
    return sentCount;
}

function flushWithBeacon(): void {
    const url = _config?.collectorUrl || DEFAULT_COLLECTOR_URL;
    const queue = loadQueue();

    for (const event of queue) {
        if (navigator.sendBeacon) {
            navigator.sendBeacon(url, JSON.stringify(event));
        }
    }

    localStorage.removeItem(QUEUE_KEY);
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Initialize the Gutricious tracker
 */
export function init(config: GutricousConfig): void {
    if (!config.workspaceId) {
        throw new Error('Gutricious: workspaceId is required');
    }

    _config = config;
    _userId = localStorage.getItem(USER_ID_KEY);

    // Setup event handlers
    if (typeof window !== 'undefined') {
        window.addEventListener('beforeunload', flushWithBeacon);
        window.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'hidden') {
                flushWithBeacon();
            }
        });
        window.addEventListener('online', () => {
            flushQueueInternal();
        });

        // Start activity tracking (heartbeat)
        const heartbeatInterval = config.heartbeatInterval ?? 30;
        if (heartbeatInterval > 0) {
            setupActivityTracking(heartbeatInterval);
        }
    }

    if (config.debug) {
        console.log('[Gutricious] Initialized with workspace:', config.workspaceId);
    }

    // Auto page view
    track('page_view', {
        title: document.title,
        path: window.location.pathname,
    });
}

/**
 * Track a custom event
 */
export function track(eventType: string, properties?: Record<string, unknown>): void {
    const event = buildEvent(eventType, properties);

    // Queue first for reliability
    enqueueEvent(event);

    if (_config?.debug) {
        console.log('[Gutricious] Queued:', eventType);
    }

    // Try to send immediately
    sendEvent(event).then((sent) => {
        if (sent) {
            dequeueEvent(event.event_id);
        }
    });
}

/**
 * Identify a user
 */
export function identify(userId: string, traits?: Record<string, unknown>): void {
    _userId = userId;
    localStorage.setItem(USER_ID_KEY, userId);

    // Fire identify event with traits
    track('identify', {
        user_id: userId,
        ...traits
    });

    if (_config?.debug) {
        console.log('[Gutricious] Identified user:', userId);
    }
}

/**
 * Register a command handler for server-driven UI
 */
export function onCommand(callback: CommandHandler): void {
    _commandListeners.push(callback);
}

/**
 * Remove a command handler
 */
export function offCommand(callback: CommandHandler): void {
    const index = _commandListeners.indexOf(callback);
    if (index > -1) {
        _commandListeners.splice(index, 1);
    }
}

/**
 * Flush all queued events
 */
export async function flush(): Promise<number> {
    return flushQueueInternal();
}

/**
 * Reset the tracker (logout)
 */
export function reset(): void {
    _userId = null;
    localStorage.removeItem(USER_ID_KEY);
    localStorage.removeItem(SESSION_KEY);
    // Keep anonymous_id for cross-session continuity

    if (_config?.debug) {
        console.log('[Gutricious] Tracker reset');
    }
}

/**
 * Get the current anonymous ID
 */
export function getAnonymousId(): string | null {
    return typeof localStorage !== 'undefined'
        ? localStorage.getItem(ANONYMOUS_ID_KEY)
        : null;
}

/**
 * Get the current user ID
 */
export function getUserId(): string | null {
    return _userId;
}

/**
 * Get the current session ID
 */
export function getSessionId(): string | null {
    if (typeof localStorage === 'undefined') return null;

    try {
        const session = JSON.parse(localStorage.getItem(SESSION_KEY) || 'null');
        return session?.id || null;
    } catch {
        return null;
    }
}

/**
 * Get queue statistics
 */
export function getQueueStats(): { count: number; oldestMs: number | null } {
    const queue = loadQueue();
    if (queue.length === 0) {
        return { count: 0, oldestMs: null };
    }

    const oldest = Math.min(...queue.map(e => e.timestamp));
    return {
        count: queue.length,
        oldestMs: Date.now() - oldest,
    };
}

/**
 * Manually trigger a page ping (for SPA navigation)
 */
export function pagePing(): void {
    track('page_ping', {
        time_on_page: Math.floor(performance.now() / 1000),
        is_active: true,
        url: window.location.href,
        title: document.title,
    });
}

// ============================================================================
// Global API for script tag usage
// ============================================================================

if (typeof window !== 'undefined') {
    (window as unknown as { Gutricious: unknown }).Gutricious = {
        init,
        track,
        identify,
        flush,
        reset,
        onCommand,
        offCommand,
        getAnonymousId,
        getUserId,
        getSessionId,
        getQueueStats,
        pagePing,
    };
}
