import { readFileSync } from "node:fs";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

let cachedModule = null;
let cachedInstance = null;
let wasmInitMs = null;
let wasmBinaryBytes = null;

function ensureInstance() {
  if (cachedInstance) return cachedInstance;
  const t0 = performance.now();
  if (!cachedModule) {
    const wasmUrl = new URL("./openma_wasm.wasm", import.meta.url);
    const bytes = readFileSync(wasmUrl);
    wasmBinaryBytes = bytes.byteLength;
    cachedModule = new WebAssembly.Module(bytes);
  }
  cachedInstance = new WebAssembly.Instance(cachedModule, {});
  wasmInitMs = Number((performance.now() - t0).toFixed(3));
  return cachedInstance;
}

export function getWasmStats() {
  const inst = ensureInstance();
  const bytes = inst.exports.memory.buffer.byteLength;
  return {
    wasm_init_ms: wasmInitMs,
    wasm_binary_bytes: wasmBinaryBytes,
    wasm_memory_pages: bytes / 65536,
    wasm_memory_bytes: bytes,
  };
}

/**
 * Invokes `openma_dispatch` across the Core-MVP WASM linear-memory ABI and
 * always frees both input and output allocations immediately.
 */
export function dispatchWasm(requestObj) {
  const inst = ensureInstance();
  const { memory, openma_alloc, openma_dealloc, openma_dispatch } = inst.exports;

  const t0 = performance.now();
  const inputBytes = encoder.encode(JSON.stringify(requestObj));
  const inPtr = openma_alloc(inputBytes.length);
  if (!inPtr) {
    throw new Error("openma_alloc returned null pointer");
  }

  let outPtr = 0;
  let outLen = 0;
  try {
    new Uint8Array(memory.buffer, inPtr, inputBytes.length).set(inputBytes);
    const packed = openma_dispatch(inPtr, inputBytes.length);
    outPtr = Number((packed >> 32n) & 0xffffffffn);
    outLen = Number(packed & 0xffffffffn);
    if (!outPtr || !outLen) {
      throw new Error("openma_dispatch returned empty response");
    }
    const raw = decoder.decode(new Uint8Array(memory.buffer, outPtr, outLen));
    const parsed = JSON.parse(raw);
    const elapsedMs = Number((performance.now() - t0).toFixed(3));
    return { parsed, elapsedMs };
  } finally {
    openma_dealloc(inPtr, inputBytes.length);
    if (outPtr && outLen) {
      openma_dealloc(outPtr, outLen);
    }
  }
}
