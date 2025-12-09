import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import replace from '@rollup/plugin-replace';
import { readFileSync } from 'fs';

// Read version from package.json
const pkg = JSON.parse(readFileSync('./package.json', 'utf8'));
const version = pkg.version;

const banner = `/*!
 * @gutricious/browser-tracker v${version}
 * High-performance analytics with offline support
 * (c) ${new Date().getFullYear()} Gutricious
 */`;

export default [
    // ESM build
    {
        input: 'src/index.ts',
        output: {
            file: 'dist/index.esm.js',
            format: 'esm',
            banner,
            sourcemap: true,
        },
        plugins: [
            replace({
                preventAssignment: true,
                values: {
                    'TRACKER_VERSION': JSON.stringify(version),
                    'process.env.NODE_ENV': JSON.stringify('production'),
                },
            }),
            resolve({ browser: true }),
            commonjs(),
            typescript({ tsconfig: './tsconfig.json' }),
        ],
    },

    // CJS build
    {
        input: 'src/index.ts',
        output: {
            file: 'dist/index.cjs.js',
            format: 'cjs',
            banner,
            sourcemap: true,
            exports: 'named',
        },
        plugins: [
            replace({
                preventAssignment: true,
                values: {
                    'TRACKER_VERSION': JSON.stringify(version),
                    'process.env.NODE_ENV': JSON.stringify('production'),
                },
            }),
            resolve({ browser: true }),
            commonjs(),
            typescript({ tsconfig: './tsconfig.json' }),
        ],
    },

    // UMD build (minified, for CDN/script tag)
    {
        input: 'src/index.ts',
        output: {
            file: 'dist/gutricious-tracker.min.js',
            format: 'umd',
            name: 'Gutricious',
            banner,
            sourcemap: true,
        },
        plugins: [
            replace({
                preventAssignment: true,
                values: {
                    'TRACKER_VERSION': JSON.stringify(version),
                    'process.env.NODE_ENV': JSON.stringify('production'),
                },
            }),
            resolve({ browser: true }),
            commonjs(),
            typescript({ tsconfig: './tsconfig.json' }),
            terser({
                compress: {
                    drop_console: true,
                    drop_debugger: true,
                },
                output: {
                    comments: /^!/,
                },
            }),
        ],
    },
];
