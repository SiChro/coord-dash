// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Simon Chromec
// Orchestrator: the states of a run, which changes are allowed, and who may make them.
// 'system' = the workflow engine; 'user' = a person pressing a button in the dashboard.
// 'dev' = a development you started (dev.js): it may go on by itself, but only with its own runs,
// and it never accepts anything: "collected" means checks and review passed, "accepted" is yours.
// Workers (the AI programs) are neither: nothing they print can change a state by itself.

export const TITLES = {
  queued: 'Queued',
  implementing: 'Implementing',
  validating: 'Running the checks',
  reviewing: 'In review',
  repairing: 'Repairing',
  awaiting_approval: 'Waiting for your decision',
  blocked: 'Blocked',
  interrupted: 'Interrupted',
  accepted: 'Accepted',
  collected: 'Taken into the development',
  rejected: 'Rejected',
  cancelled: 'Cancelled',
  failed: 'Failed',
};

export const ACTIVE = ['implementing', 'validating', 'reviewing', 'repairing']; // the engine moves these on
export const FINAL = ['accepted', 'collected', 'rejected', 'cancelled', 'failed'];
export const NEEDS_USER = ['awaiting_approval', 'blocked', 'interrupted'];

const S = ['system'];
const U = ['user'];
const UD = ['user', 'dev'];
const stopped = { blocked: S, interrupted: S, failed: S, cancelled: U };

// from → { to: who may do it }
export const TRANSITIONS = {
  queued: { implementing: S, blocked: S, failed: S, cancelled: U },
  implementing: { validating: S, ...stopped },
  validating: { reviewing: S, repairing: S, ...stopped },
  reviewing: { awaiting_approval: S, repairing: S, ...stopped },
  repairing: { validating: S, ...stopped },
  awaiting_approval: { accepted: U, collected: ['dev'], rejected: U, repairing: U, cancelled: UD },
  // back to the step that was stopped (resume), or a repair with your instructions
  blocked: { implementing: UD, validating: UD, reviewing: UD, repairing: UD, rejected: U, cancelled: UD },
  interrupted: { implementing: UD, validating: UD, reviewing: UD, repairing: UD, rejected: U, cancelled: UD },
  accepted: {}, collected: {}, rejected: {}, cancelled: {}, failed: {},
};

export const allowed = (from, to, who) => !!TRANSITIONS[from]?.[to]?.includes(who);
