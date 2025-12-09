/**
 * Gutricious Tracker - Offline Queue with Diamond Polish
 * 
 * Features:
 * - LocalStorage persistence
 * - Dead Letter Logic (4xx = drop, 5xx = retry)
 * - Storage Quota Safety Valve
 * - sendBeacon for unload
 */

// Version injected by build (may not exist in all contexts)
declare const TRACKER_VERSION: string | undefined;

const QUEUE_KEY = 'gutricious_event_queue';
const MAX_QUEUE_SIZE = 1000;
const DROP_COUNT_ON_QUOTA = 50;

export interface QueuedEvent {
    event: GutricousEvent;
    attempts: number;
    firstAttempt: number;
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

/**
 * Load queue from localStorage
 */
export function loadQueue(): QueuedEvent[] {
    try {
        const stored = localStorage.getItem(QUEUE_KEY);
        return stored ? JSON.parse(stored) : [];
    } catch (e) {
        console.error('[Gutricious] Failed to load queue:', e);
        return [];
    }
}

/**
 * Save queue to localStorage with Quota Safety Valve
 */
export function saveQueue(queue: QueuedEvent[]): void {
    // Enforce max size
    if (queue.length > MAX_QUEUE_SIZE) {
        queue = queue.slice(-MAX_QUEUE_SIZE);
        console.warn(`[Gutricious] Queue trimmed to ${MAX_QUEUE_SIZE} events`);
    }

    try {
        localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    } catch (e: any) {
        // DIAMOND POLISH #2: Storage Quota Safety Valve
        if (e.name === 'QuotaExceededError' || e.code === 22) {
            console.warn(`[Gutricious] Storage quota exceeded, dropping oldest ${DROP_COUNT_ON_QUOTA} events`);

            // Drop oldest events to make space (recent data > stale data)
            queue = queue.slice(DROP_COUNT_ON_QUOTA);

            try {
                localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
            } catch (innerError) {
                console.error('[Gutricious] Failed to save even after dropping events:', innerError);
                // Last resort: clear the queue entirely
                localStorage.removeItem(QUEUE_KEY);
            }
        } else {
            console.error('[Gutricious] Failed to save queue:', e);
        }
    }
}

/**
 * Add event to queue
 */
export function enqueue(event: GutricousEvent): void {
    const queue = loadQueue();
    queue.push({
        event,
        attempts: 0,
        firstAttempt: Date.now()
    });
    saveQueue(queue);
}

/**
 * Remove event from queue by ID
 */
export function dequeue(eventId: string): void {
    const queue = loadQueue().filter(q => q.event.event_id !== eventId);
    saveQueue(queue);
}

/**
 * Process response and decide retry behavior
 * DIAMOND POLISH #1: Dead Letter Logic
 */
export function handleResponse(
    eventId: string,
    status: number,
    onDrop?: (event: GutricousEvent, reason: string) => void
): { retry: boolean; dropped: boolean } {
    const queue = loadQueue();
    const item = queue.find(q => q.event.event_id === eventId);

    if (!item) {
        return { retry: false, dropped: false };
    }

    // 2xx: Success - remove from queue
    if (status >= 200 && status < 300) {
        dequeue(eventId);
        return { retry: false, dropped: false };
    }

    // 4xx: Client Error - DROP IMMEDIATELY (Poison Pill Defense)
    if (status >= 400 && status < 500) {
        console.error(`[Gutricious] Event ${eventId} dropped: ${status} Client Error (will not retry)`);
        onDrop?.(item.event, `HTTP ${status}`);
        dequeue(eventId);
        return { retry: false, dropped: true };
    }

    // 5xx: Server Error - Retry with backoff
    if (status >= 500) {
        item.attempts++;

        // Max 5 retries
        if (item.attempts >= 5) {
            console.error(`[Gutricious] Event ${eventId} dropped after 5 retries`);
            onDrop?.(item.event, 'Max retries exceeded');
            dequeue(eventId);
            return { retry: false, dropped: true };
        }

        saveQueue(queue);
        return { retry: true, dropped: false };
    }

    return { retry: true, dropped: false };
}

/**
 * Send event with retry logic
 */
export async function sendEvent(
    event: GutricousEvent,
    collectorUrl: string,
    options?: { useBeacon?: boolean }
): Promise<boolean> {
    const payload = JSON.stringify(event);

    // Use sendBeacon for reliability during unload
    if (options?.useBeacon && navigator.sendBeacon) {
        const blob = new Blob([payload], { type: 'application/json' });
        return navigator.sendBeacon(collectorUrl, blob);
    }

    try {
        const response = await fetch(collectorUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payload,
            keepalive: true // Critical for page unload
        });

        const result = handleResponse(event.event_id, response.status);
        return !result.dropped && !result.retry;
    } catch (e) {
        // Network error - keep in queue for retry
        console.warn('[Gutricious] Network error, event queued for retry');
        return false;
    }
}

/**
 * Flush all queued events
 */
export async function flushQueue(collectorUrl: string): Promise<number> {
    const queue = loadQueue();
    let sentCount = 0;

    for (const item of queue) {
        const success = await sendEvent(item.event, collectorUrl);
        if (success) {
            sentCount++;
        }
    }

    return sentCount;
}

/**
 * Flush with sendBeacon (for page unload)
 */
export function flushWithBeacon(collectorUrl: string): number {
    const queue = loadQueue();
    let sentCount = 0;

    for (const item of queue) {
        const blob = new Blob([JSON.stringify(item.event)], { type: 'application/json' });
        if (navigator.sendBeacon(collectorUrl, blob)) {
            sentCount++;
        }
    }

    // Clear queue after beacon (can't verify delivery)
    localStorage.removeItem(QUEUE_KEY);

    return sentCount;
}

/**
 * Get queue stats
 */
export function getQueueStats(): { count: number; oldestMs: number | null } {
    const queue = loadQueue();
    if (queue.length === 0) {
        return { count: 0, oldestMs: null };
    }

    const oldest = Math.min(...queue.map(q => q.firstAttempt));
    return {
        count: queue.length,
        oldestMs: Date.now() - oldest
    };
}
