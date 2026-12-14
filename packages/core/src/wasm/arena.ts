/**
 * Lazy typed-array buffer inside wasm linear memory.
 *
 * AssemblyScript array parameters are pointers to array *objects* (header +
 * payload), not to the raw samples. `dataStart` resolves the payload pointer,
 * and the returned view is rebuilt on each call because wasm memory growth
 * detaches every existing view.
 */
export interface ArenaSlot<T> {
  /** Pointer to the AssemblyScript array object (what wasm exports expect). */
  ptr: number;
  /** JS view over the array payload (what JS code reads/writes). */
  view: T;
}

export function createWasmArena<T>(
  memory: WebAssembly.Memory,
  allocate: (length: number) => number,
  dataStart: (arrayPtr: number) => number,
  createView: (buffer: ArrayBuffer, dataPtr: number, length: number) => T,
): (length: number) => ArenaSlot<T> {
  let objectPtr = 0;
  let dataPtr = 0;
  let lengthValue = -1;

  return (length: number): ArenaSlot<T> => {
    if (lengthValue !== length) {
      objectPtr = allocate(length);
      dataPtr = dataStart(objectPtr);
      lengthValue = length;
    }
    return {
      ptr: objectPtr,
      view: createView(memory.buffer, dataPtr, length),
    };
  };
}
