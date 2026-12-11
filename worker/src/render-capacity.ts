let occupied = false;

export async function withRenderCapacity<T>(work: () => Promise<T>): Promise<T | undefined> {
  if (occupied) return undefined;
  occupied = true;
  try {
    return await work();
  } finally {
    occupied = false;
  }
}
