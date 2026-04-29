export type ServiceGroup = "BE" | "FE" | "BO_FE";

export interface ServiceConfig {
  name: string;
  gitlabProjectId: number;
  defaultBranch: string;
  domain?: string;
  /**
   * Which release group this service belongs to. Used by the planner /
   * readiness check to classify tickets by their linked MRs when the ticket
   * summary doesn't carry a [GROUP] prefix.
   */
  group: ServiceGroup;
}

/**
 * Add new services here as they come online. gitlabProjectId is the numeric
 * "Project ID" from GitLab → Settings → General.
 */
export const SERVICES: ServiceConfig[] = [
  { name: "promotion-api", gitlabProjectId: 99, defaultBranch: "main", domain: "promotions", group: "BE" },
  { name: "backoffice-gateway", gitlabProjectId: 75, defaultBranch: "main", domain: "backoffice", group: "BE" },
];

export function findServiceByProjectId(projectId: number): ServiceConfig | undefined {
  return SERVICES.find((s) => s.gitlabProjectId === projectId);
}
