import type { TestContext } from "node:test";

// Project discovery stops at home. Never inherit a .git marker above the fixture.
export function useFixtureHome(t: TestContext, root: string): void {
  const previous = process.env.HOME;
  process.env.HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
}
