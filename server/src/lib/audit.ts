import type { Prisma } from '@prisma/client';
import { ApiError } from './http.js';

/** Copie JSON d'un enregistrement pour le journal, sans les données techniques d'idempotence. */
export function auditSnapshot(value: unknown): Prisma.InputJsonValue {
  const snapshot = JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
  delete snapshot.idempotencyKey;
  delete snapshot.requestHash;
  return snapshot as Prisma.InputJsonValue;
}

/** Identité enregistrée dans le journal, y compris en mode gérant. */
export function auditActor(req: {
  user?: { id: string; email: string; impersonatedBy?: { id: string; email: string } };
}) {
  if (!req.user) throw new ApiError('Authentification requise.', 401);
  return {
    acteurId: req.user.impersonatedBy?.id ?? req.user.id,
    acteurEmail: req.user.impersonatedBy
      ? `${req.user.impersonatedBy.email} (mode gérant : ${req.user.email})`
      : req.user.email,
  };
}
