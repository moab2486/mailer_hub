import type { Prisma } from "../generated/client/client.js";

type AuditStore = Pick<Prisma.TransactionClient, "auditLog">;

export interface AuditEvent {
  organizationId: string;
  actorUserId?: string | null;
  action: string;
  entityType: string;
  entityId?: string | null;
  metadata?: Record<string, string | number | boolean | null>;
}

export async function writeAuditEvent(store: AuditStore, event: AuditEvent) {
  await store.auditLog.create({
    data: {
      organizationId: event.organizationId,
      actorUserId: event.actorUserId ?? null,
      action: event.action,
      entityType: event.entityType,
      entityId: event.entityId ?? null,
      metadata: event.metadata ?? {},
    },
  });
}
