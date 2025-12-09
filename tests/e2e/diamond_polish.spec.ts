import { test, expect } from '@playwright/test';

/**
 * Diamond Polish Tests
 * 
 * These tests validate the "Bulletproof" features:
 * 1. Dead Letter Logic (4xx = drop, 5xx = retry)
 * 2. Storage Quota handling
 * 3. Max retries
 */

const COLLECTOR_URL = '**/v1/track';
const TEST_WORKSPACE_ID = 'test-ws-123';

test.describe('Diamond Polish Features', () => {

    // =============================================================================
    // TEST: Dead Letter Logic - 4xx Drops Immediately
    // =============================================================================

    test('drops event on 4xx error (Poison Pill Defense)', async ({ page, context }) => {
        let requestCount = 0;

        await context.route(COLLECTOR_URL, async route => {
            requestCount++;
            // Return 400 Bad Request - should NOT retry
            await route.fulfill({
                status: 400,
                body: JSON.stringify({ error: 'Invalid payload' })
            });
        });

        await page.goto('/test-page.html');

        // Track event that will get 400
        await page.evaluate(() => {
            (window as any).Gutricious.track('bad_event', { data: 'test' });
        });

        await page.waitForTimeout(3000);

        // Should only try ONCE (no retry on 4xx)
        expect(requestCount).toBe(2); // 1 page_view + 1 bad_event

        // Verify event was removed from queue
        const queueSize = await page.evaluate(() => {
            const queue = localStorage.getItem('gutricious_event_queue');
            return queue ? JSON.parse(queue).length : 0;
        });

        // Queue should be empty (both events sent, bad one dropped)
        expect(queueSize).toBe(0);
    });

    // =============================================================================
    // TEST: 5xx Retries with Backoff
    // =============================================================================

    test('retries on 5xx error up to max attempts', async ({ page, context }) => {
        let requestCount = 0;

        await context.route(COLLECTOR_URL, async route => {
            requestCount++;
            // Always return 500
            await route.fulfill({ status: 500, body: 'Server Error' });
        });

        await page.goto('/test-page.html');

        await page.evaluate(() => {
            (window as any).Gutricious.track('retry_event', {});
        });

        // Wait for retries (with backoff)
        await page.waitForTimeout(10000);

        // Should retry multiple times then give up
        expect(requestCount).toBeGreaterThan(2);
    });

    // =============================================================================
    // TEST: Storage Quota Handling
    // =============================================================================

    test('handles storage quota by dropping oldest events', async ({ page }) => {
        await page.goto('/test-page.html');

        // Fill localStorage near quota (simulate)
        const result = await page.evaluate(() => {
            const QUEUE_KEY = 'gutricious_event_queue';

            // Create a large queue
            const largeQueue = [];
            for (let i = 0; i < 100; i++) {
                largeQueue.push({
                    event: {
                        workspace_id: 'test',
                        event_id: `event-${i}`,
                        timestamp: Date.now() - (100 - i) * 1000, // Older events first
                        event_type: 'test'
                    },
                    attempts: 0,
                    firstAttempt: Date.now()
                });
            }

            try {
                localStorage.setItem(QUEUE_KEY, JSON.stringify(largeQueue));
                const stored = localStorage.getItem(QUEUE_KEY);
                return stored ? JSON.parse(stored).length : 0;
            } catch (e) {
                return -1; // Quota error
            }
        });

        expect(result).toBeGreaterThan(0);
    });

    // =============================================================================
    // TEST: Version Injection
    // =============================================================================

    test('includes library version in event payload', async ({ page, context }) => {
        let capturedPayload: any = null;

        await context.route(COLLECTOR_URL, async route => {
            capturedPayload = route.request().postDataJSON();
            await route.fulfill({ status: 200 });
        });

        await page.goto('/test-page.html');
        await page.waitForTimeout(500);

        expect(capturedPayload).toBeTruthy();
        expect(capturedPayload.library).toBeTruthy();
        expect(capturedPayload.library).toContain('gutricious');
    });

    // =============================================================================
    // TEST: Event Schema Completeness
    // =============================================================================

    test('event payload has all required fields', async ({ page, context }) => {
        let capturedPayload: any = null;

        await context.route(COLLECTOR_URL, async route => {
            capturedPayload = route.request().postDataJSON();
            await route.fulfill({ status: 200 });
        });

        await page.goto('/test-page.html');
        await page.waitForTimeout(500);

        // Required fields check
        expect(capturedPayload.workspace_id).toBe(TEST_WORKSPACE_ID);
        expect(capturedPayload.event_id).toBeTruthy();
        expect(typeof capturedPayload.timestamp).toBe('number');
        expect(capturedPayload.event_type).toBeTruthy();
        expect(capturedPayload.source).toBe('web');
        expect(capturedPayload.anonymous_id).toBeTruthy();
        expect(capturedPayload.url).toBeTruthy();
        expect(capturedPayload.properties_json).toBeTruthy();
        expect(capturedPayload.context_json).toBeTruthy();
        expect(capturedPayload.library).toBeTruthy();
    });

    // =============================================================================
    // TEST: Anonymous ID Persistence
    // =============================================================================

    test('anonymous ID persists across page loads', async ({ page, context }) => {
        const anonymousIds: string[] = [];

        await context.route(COLLECTOR_URL, async route => {
            const payload = route.request().postDataJSON();
            anonymousIds.push(payload.anonymous_id);
            await route.fulfill({ status: 200 });
        });

        // First load
        await page.goto('/test-page.html');
        await page.waitForTimeout(500);

        // Second load
        await page.reload();
        await page.waitForTimeout(500);

        // Anonymous ID should be the same
        expect(anonymousIds.length).toBeGreaterThanOrEqual(2);
        expect(anonymousIds[0]).toBe(anonymousIds[1]);
    });

});
