/**
 * Saves a new grid, then starts its first scan. Once the grid exists, a scan that fails to start is
 * reported next to the grid's id instead of thrown: throwing kept people on the form, and every
 * retry there saved another copy of the grid, each with its own monthly schedule.
 */
export async function saveGrid(create: () => Promise<{ id: string }>, start?: (id: string) => Promise<unknown>): Promise<{ id: string; scanError: string | null }> {
  const { id } = await create();
  if (!start) return { id, scanError: null };
  try {
    await start(id);
    return { id, scanError: null };
  } catch (error) {
    return { id, scanError: error instanceof Error ? error.message : "Unknown error" };
  }
}
