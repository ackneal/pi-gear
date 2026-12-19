import type { TaskSnapshot } from "../../team/types.ts";

/** Missing UI state is not evidence that the runtime aborted a task. */
export type TaskViewSnapshot = Omit<TaskSnapshot, "status"> & {
  status: TaskSnapshot["status"] | "unknown";
};
