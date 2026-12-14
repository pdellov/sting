import { matchesCriticalFlow, normArea } from './stories.mjs';

// Triage score, 0 to 100. Four components, each scaled to 0..1 and mixed with the weights from
// `triage.weights` in the config:
//   users        unique users affected, saturating at 50
//   severity     a blocking error counts most, then friction, then an idea
//   criticality  how much the project already cares about the area
//   recency      how recently the signal was seen (half-life of about ten days)

export function usersFactor(users) {
  return Math.min(1, Math.log10(1 + Math.max(0, users)) / Math.log10(51));
}

export const severityFactor = (severity) => (severity >= 3 ? 1 : severity === 2 ? 0.6 : 0.3);

export function recencyFactor(lastSeen, now = new Date()) {
  const days = Math.max(0, (now.getTime() - new Date(lastSeen).getTime()) / 86_400_000);
  return Math.exp(-days / 14);
}

/** 1 for a critical area, 0.5 for one with approved stories, 0.2 for anything else. */
export function areaCriticality(stories, config, area) {
  const target = normArea(area);
  const inArea = stories.filter((s) => normArea(s.area) === target);
  const flows = config.gate?.critical_flows ?? [];
  if (inArea.some((s) => s.critical) || flows.some((f) => normArea(f) === target) || inArea.some((s) => matchesCriticalFlow(s, flows))) return 1;
  if (inArea.some((s) => s.status === 'approved')) return 0.5;
  return 0.2;
}

export function scoreOpportunity({ users, severity, criticality, lastSeen, weights, now = new Date() }) {
  const w = weights ?? { users: 0.35, severity: 0.35, criticality: 0.2, recency: 0.1 };
  const total = w.users + w.severity + w.criticality + w.recency || 1;
  const mix = w.users * usersFactor(users) + w.severity * severityFactor(severity) + w.criticality * criticality + w.recency * recencyFactor(lastSeen, now);
  return Math.round((100 * mix) / total);
}
