import { defineConfig } from '@playwright/test';
export default defineConfig({ testDir:'./test/browser',timeout:240_000,expect:{timeout:20_000},workers:1,fullyParallel:false,retries:0,reporter:'list',outputDir:'test-results',use:{browserName:'chromium',actionTimeout:15_000,headless:true,viewport:{width:1440,height:1000},trace:'off',video:'off',screenshot:'off'} });
