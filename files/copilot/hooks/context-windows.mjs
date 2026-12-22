// Default-tier prompt budgets of models whose long-context tier allows more prompt tokens.
// The auto-compact extension caches them from the model catalog; the context-advice hook reads the cache.
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const MAX_FOCUS = 400;
const STEP = 10000;
// The 10K-step thresholds need a default window of at least 100K.
const MIN_STANDARD = 100000;
const PRICES = ["input_price", "output_price", "cache_read_price", "cache_write_price", "cache_write_1h_price"];
// Used only while no cache with a valid entry exists. priceJump: the long tier bills more per token above the default budget.
const FALLBACK = [
    ["gpt-6.3-astra", { standard: 272000, priceJump: true }],
    ["claude-opus-5.6", { standard: 200000, priceJump: false }],
    ["claude-opus-5.5", { standard: 200000, priceJump: false }],
];

function valid(window) {
    return Number.isSafeInteger(window?.standard) && window.standard >= MIN_STANDARD
        && typeof window.priceJump === "boolean";
}

export function windowsPath(env = process.env) {
    return join(env.COPILOT_HOME || join(homedir(), ".copilot"), "cache", "context-windows.json");
}

const camel = (key) => key.replace(/_(\w)/g, (_, c) => c.toUpperCase());
const field = (tier, key) => tier?.[key] ?? tier?.[camel(key)];
const higher = (a, b) => Number.isFinite(a) && Number.isFinite(b) && a > b;

// session.rpc.model.list() returns the API's token_prices.{default,long_context};
// the SDK's listModels() flattens the default tier into tokenPrices with a nested longContext.
function tiers(billing) {
    const raw = billing?.token_prices;
    if (raw) {
        return [raw.default, raw.long_context];
    }
    return [billing?.tokenPrices, billing?.tokenPrices?.longContext];
}

export function windowsFromModels(list) {
    const windows = new Map();
    for (const model of Array.isArray(list) ? list : []) {
        const [prices, long] = tiers(model?.billing);
        const window = {
            standard: field(prices, "max_prompt_tokens"),
            priceJump: PRICES.some((key) => higher(field(long, key), field(prices, key))),
        };
        if (typeof model?.id === "string" && valid(window) && higher(field(long, "max_prompt_tokens"), window.standard)) {
            windows.set(model.id, window);
        }
    }
    return windows;
}

// A session lists only the models it may select, so a model missing from the list keeps its entry.
// A listed model with prices but no larger long tier loses it.
export function mergeWindows(current, list) {
    const merged = new Map(current);
    for (const model of Array.isArray(list) ? list : []) {
        const [prices] = tiers(model?.billing);
        if (typeof model?.id === "string" && prices && typeof prices === "object") {
            merged.delete(model.id);
        }
    }
    for (const [id, window] of windowsFromModels(list)) {
        merged.set(id, window);
    }
    return merged;
}

// A cache with a valid entry is authoritative, so a model that loses its long tier loses the advice too.
export function readWindows(env = process.env) {
    try {
        const models = JSON.parse(readFileSync(windowsPath(env), "utf8"))?.models;
        if (models && typeof models === "object" && !Array.isArray(models)) {
            const windows = new Map(Object.entries(models).filter(([, window]) => valid(window)));
            if (windows.size) {
                return windows;
            }
        }
    } catch {
        // Fall back below when the cache is missing or unreadable.
    }
    return new Map(FALLBACK);
}

export function writeWindows(windows, env = process.env) {
    const path = windowsPath(env);
    const text = JSON.stringify({ models: Object.fromEntries(windows) }, null, 2) + "\n";
    try {
        if (readFileSync(path, "utf8") === text) {
            return;
        }
    } catch {
        // Write a missing or unreadable cache.
    }
    mkdirSync(dirname(path), { recursive: true });
    // Sessions starting together each write their own file before the atomic rename.
    const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
    try {
        writeFileSync(temp, text);
        renameSync(temp, path);
    } catch (error) {
        rmSync(temp, { force: true });
        throw error;
    }
}

// review: about 2/3 of the default window; compact: 85% rounded down;
// margin: how far the input grows after keeping the details before asking again.
export function thresholds(standard) {
    return {
        review: Math.round(standard * 2 / 3 / STEP) * STEP,
        compact: Math.floor(standard * 0.85 / STEP) * STEP,
        margin: Math.round(standard * 0.11 / STEP) * STEP,
    };
}
