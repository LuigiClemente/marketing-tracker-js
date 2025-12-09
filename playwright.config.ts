import { defineConfig, devices } from '@playwright/test';

export default defineConfig({
    testDir: './tests/e2e',
    fullyParallel: true,
    forbidOnly: !!process.env.CI,
    retries: process.env.CI ? 2 : 0,
    workers: process.env.CI ? 1 : undefined,
    reporter: 'html',

    use: {
        baseURL: 'http://localhost:3333',
        trace: 'on-first-retry',
    },

    // Serve test HTML files
    webServer: {
        command: 'npx serve tests/e2e -l 3333',
        url: 'http://localhost:3333',
        reuseExistingServer: !process.env.CI,
        timeout: 10000,
    },

    projects: [
        {
            name: 'chromium',
            use: { ...devices['Desktop Chrome'] },
        },
    ],
});
