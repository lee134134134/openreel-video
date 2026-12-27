import { describe, it, expect, beforeEach, vi } from "vitest";
import type { VideogenPlan } from "@openreel/plugin-sdk";

const h = vi.hoisted(() => ({
  listVideogenJobs: vi.fn(),
  createVideogenJob: vi.fn(),
  subscribeVideogenEvents: vi.fn(() => () => {}),
  getVideogenJob: vi.fn(),
  runVideogenJob: vi.fn(),
  projectId: "project-web",
}));

vi.mock("../services/server-ai/agents", () => ({
  listVideogenJobs: h.listVideogenJobs,
  createVideogenJob: h.createVideogenJob,
  subscribeVideogenEvents: h.subscribeVideogenEvents,
  getVideogenJob: h.getVideogenJob,
  runVideogenJob: h.runVideogenJob,
}));

vi.mock("./project-store", () => ({
  useProjectStore: {
    getState: () => ({ project: { id: h.projectId } }),
  },
}));

import { isJobVisibleSince, useVideogenJobsStore } from "./videogen-jobs-store";

const store = () => useVideogenJobsStore.getState();

const plan: VideogenPlan = {
  options: { title: "Test", aspectRatio: "9:16", fps: 30, resolution: 720 },
  scenes: [],
  estimatedDurationSec: 0,
};

const sampleJob = (id: string) => ({
  id,
  state: "done" as const,
  progress: 1,
  plan,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

describe("videogen-jobs-store", () => {
  beforeEach(() => {
    localStorage.clear();
    store().resetJobs();
    useVideogenJobsStore.setState({ projectPlanIds: {}, jobsCreatedAfterByProject: {} });
    h.projectId = "project-web";
    vi.clearAllMocks();
  });

  it("resetJobs empties jobs/errors/subscriptions but preserves the current project's planIds", () => {
    h.subscribeVideogenEvents.mockReturnValueOnce(() => {});
    useVideogenJobsStore.setState({
      jobs: { j1: sampleJob("j1") },
      planIds: { j1: "plan-1" },
      projectPlanIds: { "project-web": { j1: "plan-1" } },
      errors: { j1: "error" },
    });
    store().subscribe("j1");

    store().resetJobs();

    expect(store().jobs).toEqual({});
    expect(store().planIds).toEqual({ j1: "plan-1" });
    expect(store().errors).toEqual({});
    expect(store().starting).toBe(false);
  });

  it("resetJobs restores persisted planIds for the current project", () => {
    useVideogenJobsStore.setState({
      planIds: { old: "old-plan" },
      projectPlanIds: { "project-web": { j1: "plan-1" } },
    });

    store().resetJobs();

    expect(store().planIds).toEqual({ j1: "plan-1" });
  });

  it("starts a fresh thread by clearing current jobs and persisting a project cutoff", () => {
    vi.spyOn(Date, "now").mockReturnValue(2_000);
    useVideogenJobsStore.setState({ jobs: { old: sampleJob("old") }, errors: { old: "error" } });

    store().startNewConversation();

    expect(store().jobs).toEqual({});
    expect(store().errors).toEqual({});
    expect(store().jobsCreatedAfterByProject["project-web"]).toBe(2_000);
    expect(isJobVisibleSince({ ...sampleJob("old"), createdAt: new Date(1_000).toISOString() }, 2_000)).toBe(false);
    expect(isJobVisibleSince({ ...sampleJob("new"), createdAt: new Date(2_001).toISOString() }, 2_000)).toBe(true);
  });

  it("hides legacy completed jobs with invalid timestamps but keeps interrupted jobs recoverable", () => {
    const cutoff = 2_000;
    const malformedJob = {
      ...sampleJob("legacy-done"),
      createdAt: "not-a-date",
      updatedAt: "also-not-a-date",
    };
    const oldRunning = {
      ...sampleJob("running"),
      state: "running" as const,
      createdAt: new Date(1_000).toISOString(),
    };
    const recentlyCancelled = {
      ...sampleJob("cancelled"),
      state: "cancelled" as const,
      createdAt: new Date(1_000).toISOString(),
      updatedAt: new Date(2_500).toISOString(),
    };
    const staleCancelled = {
      ...recentlyCancelled,
      id: "stale-cancelled",
      updatedAt: new Date(1_500).toISOString(),
    };

    expect(isJobVisibleSince(malformedJob, cutoff)).toBe(false);
    expect(isJobVisibleSince(oldRunning, cutoff)).toBe(true);
    expect(isJobVisibleSince(recentlyCancelled, cutoff)).toBe(true);
    expect(isJobVisibleSince(staleCancelled, cutoff)).toBe(false);
  });

  it("loadJobs passes project id to listVideogenJobs", async () => {
    h.listVideogenJobs.mockResolvedValueOnce([]);

    await store().loadJobs("p1");

    expect(h.listVideogenJobs).toHaveBeenCalledWith("p1");
  });

  it("startJob binds new jobs to the current web project and persists planIds", async () => {
    h.createVideogenJob.mockResolvedValueOnce({
      id: "j2",
      state: "draft",
      progress: 0,
      plan,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    h.subscribeVideogenEvents.mockReturnValueOnce(() => {});

    await store().startJob(plan, "artifact-1");

    expect(h.createVideogenJob).toHaveBeenCalledWith(plan, undefined, "project-web");
    expect(store().planIds.j2).toBe("artifact-1");
    expect(store().projectPlanIds["project-web"].j2).toBe("artifact-1");
  });

  it("caps projectPlanIds at 50 projects", async () => {
    h.createVideogenJob.mockResolvedValue({
      id: "j2",
      state: "draft",
      progress: 0,
      plan,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });

    for (let i = 0; i < 51; i++) {
      h.projectId = `project-${i}`;
      await store().startJob(plan, `artifact-${i}`);
    }

    expect(Object.keys(store().projectPlanIds)).toHaveLength(50);
    expect(store().projectPlanIds["project-0"]).toBeUndefined();
    expect(store().projectPlanIds["project-50"]).toBeDefined();
  });
});
