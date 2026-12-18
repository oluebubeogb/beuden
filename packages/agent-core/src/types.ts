export type ProjectMode = "local" | "workspace";

export interface Project {
  id: string;
  name: string;
  path: string;
  mode: ProjectMode;
  createdAt: string;
  updatedAt: string;
}

export type TaskKind = "build" | "fix";

export type TaskStatus = "pending" | "running" | "completed" | "paused" | "failed" | "stopped";

export interface Task {
  id: string;
  projectId: string;
  goal: string;
  kind: TaskKind;
  status: TaskStatus;
  currentStep: number;
  summary: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type StepStatus = "pending" | "running" | "completed" | "failed";

export interface TaskStep {
  id: string;
  taskId: string;
  idx: number;
  title: string;
  description: string;
  files: string[];
  commitMessage: string | null;
  status: StepStatus;
  commitHash: string | null;
  instructionId: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

export type InstructionStatus = "pending" | "processing" | "applied";

export interface Instruction {
  id: string;
  taskId: string;
  projectId: string;
  content: string;
  status: InstructionStatus;
  stepId: string | null;
  createdAt: string;
  processedAt: string | null;
}

export interface Activity {
  id: number;
  projectId: string;
  taskId: string | null;
  type: string;
  message: string;
  data: string | null;
  createdAt: string;
}

export interface IgnoreRule {
  projectId: string;
  path: string;
  type: string;
  createdAt: string;
}

export interface NewStepInput {
  title: string;
  description: string;
  files?: string[];
  commitMessage?: string | null;
  instructionId?: string | null;
}

export interface TaskPatch {
  status?: TaskStatus;
  currentStep?: number;
  summary?: string | null;
  error?: string | null;
  goal?: string;
}

export interface StepPatch {
  status?: StepStatus;
  title?: string;
  description?: string;
  files?: string[];
  commitMessage?: string | null;
  commitHash?: string | null;
  instructionId?: string | null;
  error?: string | null;
}
