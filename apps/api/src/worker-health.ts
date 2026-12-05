import type { Worker } from "bullmq";
import { sendOperationalAlert } from "./operations-alerts.js";

export type WorkerName = "campaign" | "verification";
export type WorkerStatus = "starting" | "ready" | "degraded" | "stopped";

interface WorkerState {
  status: WorkerStatus;
  readyAt: string | null;
  lastJobStartedAt: string | null;
  lastJobCompletedAt: string | null;
  lastJobFailedAt: string | null;
  lastErrorAt: string | null;
  failedJobs: number;
  stalledJobs: number;
}

const states = new Map<WorkerName, WorkerState>();

function createState(): WorkerState {
  return {
    status: "starting",
    readyAt: null,
    lastJobStartedAt: null,
    lastJobCompletedAt: null,
    lastJobFailedAt: null,
    lastErrorAt: null,
    failedJobs: 0,
    stalledJobs: 0,
  };
}

export function registerWorkerHealth(name: WorkerName, worker: Worker) {
  const state = createState();
  states.set(name, state);

  worker.on("ready", () => {
    state.status = "ready";
    state.readyAt = new Date().toISOString();
  });
  worker.on("active", () => {
    state.status = "ready";
    state.lastJobStartedAt = new Date().toISOString();
  });
  worker.on("completed", () => {
    state.lastJobCompletedAt = new Date().toISOString();
  });
  worker.on("failed", (job) => {
    if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
      state.failedJobs += 1;
      state.lastJobFailedAt = new Date().toISOString();
    }
  });
  worker.on("stalled", (jobId) => {
    state.stalledJobs += 1;
    state.lastErrorAt = new Date().toISOString();
    void sendOperationalAlert(`${name}.worker.stalled`, `${name} worker stalled job ${jobId}.`);
  });
  worker.on("error", () => {
    state.status = "degraded";
    state.lastErrorAt = new Date().toISOString();
    void sendOperationalAlert(`${name}.worker.error`, `${name} worker reported an operational error.`);
  });

  return () => {
    state.status = "stopped";
  };
}

export function getWorkerHealth() {
  return Object.fromEntries(
    [...states.entries()].map(([name, state]) => [name, { ...state }]),
  ) as Partial<Record<WorkerName, WorkerState>>;
}
