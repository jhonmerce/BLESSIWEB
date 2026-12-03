import { Router } from 'express';
import { z } from 'zod';
import type { Prisma, PrismaClient } from '@prisma/client';
import type { AuthRequest } from '../middleware.js';
import { ApiError, asyncRoute, date, optionalText, positive, text } from '../lib/http.js';
import { nextDriverFuelBalance, total, weightedAveragePrice } from '../domain.js';
import { amountInUSD, cdfPerUsd, convertedAmount, conversionForDate } from '../lib/currency.js';
import {
  idempotencyKey as parseIdempotencyKey,
  isUniqueConstraintError,
  requestHash as hashRequest,
} from '../lib/idempotency.js';
import { dateFromQuery, paginationFromQuery } from '../lib/pagination.js';
import { requireRole } from '../lib/roles.js';
import { auditActor, auditSnapshot } from '../lib/audit.js';

const fundingInput = z.object({
  carburantId: z.string().min(1),
  quantite: positive,
  prixUnitaire: positive,
  devise: z.enum(['USD', 'CDF']),
  date,
  description: optionalText(250),
});
type FundingInput = z.infer<typeof fundingInput>;

/** Tolérance d'arrondi sur les litres (colonnes à 3 décimales). */
const LITRE_EPSILON = 0.0005;

function fundingSnapshot(
  mouvement: Record<string, unknown> & {
    montant: unknown;
    quantite: unknown;
    variationUSD: unknown;
  },
  chauffeur?: { nom: string; plaque: string } | null,
) {
  const quantity = Number(mouvement.quantite || 0);
  return auditSnapshot({
    ...mouvement,
    prixUnitaire: quantity > 0 ? Number(mouvement.montant) / quantity : null,
    montantUSD: mouvement.variationUSD,
    chauffeur: chauffeur ? { nom: chauffeur.nom, plaque: chauffeur.plaque } : undefined,
  });
}

/**
 * Transfère du carburant du stock station vers le compte du chauffeur.
 * Les verrous sur le chauffeur et le carburant doivent déjà être posés.
 */
async function applyFunding(
  tx: Prisma.TransactionClient,
  chauffeurId: string,
  input: FundingInput,
  extra: { idempotencyKey?: string; requestHash?: string } = {},
) {
  const chauffeur = await tx.chauffeur.findUnique({
    where: { id: chauffeurId },
    include: { entreprise: true },
  });
  if (!chauffeur) throw new ApiError('Compte chauffeur introuvable.', 404);
  if (!chauffeur.actif || !chauffeur.entreprise.actif) {
    throw new ApiError('Ce compte chauffeur est désactivé ou son entreprise est archivée.', 409);
  }
  const carburant = await tx.carburant.findUnique({ where: { id: input.carburantId } });
  if (!carburant) throw new ApiError('Carburant introuvable.', 404);
  const averageInventoryCostUSD = Number(carburant.coutMoyenUSD);
  if (averageInventoryCostUSD <= 0) {
    throw new ApiError(
      `Le coût moyen pondéré de ${carburant.nom} est inconnu. Enregistrez un achat avant cet approvisionnement.`,
      409,
    );
  }
  const conversion = await conversionForDate(tx, input.date, input.devise);
  const montant = total(input.quantite, input.prixUnitaire);
  const montantUSD = amountInUSD(montant, input.devise, conversion.rate);
  const montantCDF = input.devise === 'CDF' ? montant : convertedAmount(montant, conversion.rate);
  const stockChange = await tx.carburant.updateMany({
    where: { id: carburant.id, stock: { gte: input.quantite } },
    data: { stock: { decrement: input.quantite } },
  });
  if (!stockChange.count) {
    throw new ApiError(
      `Stock insuffisant pour approvisionner ${carburant.nom}. Disponible : ${Number(carburant.stock).toFixed(3)} L.`,
      409,
    );
  }
  const existingBalance = await tx.soldeChauffeurCarburant.findUnique({
    where: { chauffeurId_carburantId: { chauffeurId: chauffeur.id, carburantId: carburant.id } },
  });
  const oldQuantity = Number(existingBalance?.quantite || 0);
  const newQuantity = nextDriverFuelBalance(oldQuantity, input.quantite, 'APPROVISIONNEMENT');
  const newAverageCost = weightedAveragePrice(
    oldQuantity,
    Number(existingBalance?.coutMoyenUSD || 0),
    input.quantite,
    averageInventoryCostUSD,
  );
  const newPrepaidPriceUSD = weightedAveragePrice(
    oldQuantity,
    Number(existingBalance?.prixMoyenPrepayUSD || 0),
    input.quantite,
    montantUSD / input.quantite,
  );
  const balance = await tx.soldeChauffeurCarburant.upsert({
    where: { chauffeurId_carburantId: { chauffeurId: chauffeur.id, carburantId: carburant.id } },
    create: {
      chauffeurId: chauffeur.id,
      carburantId: carburant.id,
      quantite: input.quantite,
      coutMoyenUSD: newAverageCost,
      prixMoyenPrepayUSD: newPrepaidPriceUSD,
    },
    update: {
      quantite: newQuantity,
      coutMoyenUSD: newAverageCost,
      prixMoyenPrepayUSD: newPrepaidPriceUSD,
    },
  });
  const soldeUSD = Number(balance.quantite) * newPrepaidPriceUSD;
  const mouvement = await tx.mouvementCompte.create({
    data: {
      chauffeurId: chauffeur.id,
      carburantId: carburant.id,
      type: 'APPROVISIONNEMENT',
      montant,
      devise: input.devise,
      idempotencyKey: extra.idempotencyKey,
      requestHash: extra.requestHash,
      date: input.date,
      variationUSD: montantUSD,
      variationCDF: montantCDF,
      soldeUSD,
      soldeCDF: soldeUSD * cdfPerUsd(input.devise, conversion.rate),
      tauxUtilise: conversion.rate,
      quantite: input.quantite,
      variationLitres: input.quantite,
      soldeLitres: balance.quantite,
      coutUnitaireUSD: averageInventoryCostUSD,
      description: input.description || 'Avance payée par l’entreprise',
    },
  });
  await tx.mouvementStock.create({
    data: {
      carburantId: carburant.id,
      chauffeurId: chauffeur.id,
      type: 'APPROVISIONNEMENT_CHAUFFEUR',
      quantite: input.quantite,
      referenceId: mouvement.id,
      date: input.date,
    },
  });
  return {
    chauffeur,
    carburant,
    soldeAvantLitres: oldQuantity,
    soldeLitres: balance.quantite,
    mouvement,
  };
}

type FundingMovement = Prisma.MouvementCompteGetPayload<{ include: { carburant: true } }>;

/**
 * Annule un approvisionnement : retire les litres du compte chauffeur, les remet en stock
 * station au coût d'origine et trace une ligne ANNULATION dans l'historique du compte.
 * Les verrous sur le chauffeur et le carburant doivent déjà être posés.
 */
async function reverseFunding(
  tx: Prisma.TransactionClient,
  mouvement: FundingMovement,
  description: string,
) {
  const quantity = Number(mouvement.quantite || 0);
  if (!mouvement.carburantId || !mouvement.chauffeurId || quantity <= 0) {
    throw new ApiError('Cet approvisionnement est incomplet et ne peut pas être corrigé.', 409);
  }
  const fuelName = mouvement.carburant?.nom || 'ce carburant';
  const balance = await tx.soldeChauffeurCarburant.findUnique({
    where: {
      chauffeurId_carburantId: {
        chauffeurId: mouvement.chauffeurId,
        carburantId: mouvement.carburantId,
      },
    },
  });
  const available = Number(balance?.quantite || 0);
  if (!balance || available + LITRE_EPSILON < quantity) {
    throw new ApiError(
      `Correction impossible : le chauffeur a déjà consommé une partie de ces litres. Solde ${fuelName} : ${available.toFixed(3)} L, approvisionnement : ${quantity.toFixed(3)} L. Annulez d’abord les ventes concernées.`,
      409,
    );
  }
  const unitCost = Number(mouvement.coutUnitaireUSD ?? balance.coutMoyenUSD);
  const remainingRaw = available - quantity;
  const remaining = remainingRaw < LITRE_EPSILON ? 0 : remainingRaw;
  const newAverageCost =
    remaining > 0
      ? Math.max(0, available * Number(balance.coutMoyenUSD) - quantity * unitCost) / remaining
      : 0;
  const newPrepaidPrice =
    remaining > 0
      ? Math.max(
          0,
          available * Number(balance.prixMoyenPrepayUSD) - Number(mouvement.variationUSD),
        ) / remaining
      : 0;
  await tx.soldeChauffeurCarburant.update({
    where: { id: balance.id },
    data: {
      quantite: remaining,
      coutMoyenUSD: newAverageCost,
      prixMoyenPrepayUSD: newPrepaidPrice,
    },
  });

  const fuel = await tx.carburant.findUniqueOrThrow({ where: { id: mouvement.carburantId } });
  const stock = Number(fuel.stock);
  const restoredStock = stock + quantity;
  await tx.carburant.update({
    where: { id: fuel.id },
    data: {
      stock: restoredStock,
      coutMoyenUSD: (stock * Number(fuel.coutMoyenUSD) + quantity * unitCost) / restoredStock,
    },
  });
  await tx.mouvementStock.deleteMany({
    where: { referenceId: mouvement.id, type: 'APPROVISIONNEMENT_CHAUFFEUR' },
  });
  await tx.mouvementCompte.update({
    where: { id: mouvement.id },
    data: { annuleLe: new Date() },
  });
  const rate = Number(mouvement.tauxUtilise);
  const soldeUSD = remaining * newPrepaidPrice;
  await tx.mouvementCompte.create({
    data: {
      chauffeurId: mouvement.chauffeurId,
      carburantId: mouvement.carburantId,
      type: 'ANNULATION',
      montant: mouvement.montant,
      devise: mouvement.devise,
      variationUSD: -Number(mouvement.variationUSD),
      variationCDF: -Number(mouvement.variationCDF),
      soldeUSD,
      soldeCDF: rate > 0 ? soldeUSD * cdfPerUsd(mouvement.devise, rate) : 0,
      tauxUtilise: mouvement.tauxUtilise,
      quantite: quantity,
      variationLitres: -quantity,
      soldeLitres: remaining,
      date: new Date(),
      description,
      referenceVente: `ANNULATION_APPRO:${mouvement.id}`,
    },
  });
}

export function createChauffeursRouter(db: PrismaClient) {
  const router = Router();

  router.get(
    '/entreprises',
    asyncRoute(async (q, r) => {
      const includeArchived = q.query.inclureArchivees === 'true';
      if (includeArchived && (q as AuthRequest).user?.role !== 'ADMIN') {
        throw new ApiError(
          'Vous n’avez pas les droits pour consulter les entreprises archivées.',
          403,
        );
      }
      r.json(
        await db.entreprise.findMany({
          where: includeArchived ? undefined : { actif: true },
          include: { _count: { select: { chauffeurs: true } } },
          orderBy: { nom: 'asc' },
        }),
      );
    }),
  );
  router.post(
    '/entreprises',
    asyncRoute(async (q, r) => {
      const input = z
        .object({
          nom: text(2, 120),
          telephone: optionalText(40),
        })
        .parse(q.body);
      r.status(201).json(await db.entreprise.create({ data: input }));
    }),
  );
  router.patch(
    '/entreprises/:id',
    requireRole('ADMIN'),
    asyncRoute(async (q, r) => {
      const input = z.object({ actif: z.boolean() }).parse(q.body);
      const entreprise = await db.entreprise.update({
        where: { id: q.params.id },
        data: { actif: input.actif },
        include: { _count: { select: { chauffeurs: true } } },
      });
      r.json(entreprise);
    }),
  );
  router.delete(
    '/entreprises/:id',
    requireRole('ADMIN'),
    asyncRoute(async (q, r) => {
      const entreprise = await db.entreprise.findUnique({
        where: { id: q.params.id },
        include: { _count: { select: { chauffeurs: true } } },
      });
      if (!entreprise) throw new ApiError('Entreprise introuvable.', 404);
      if (entreprise._count.chauffeurs > 0) {
        throw new ApiError(
          'Cette entreprise a des chauffeurs liés. Archivez-la pour conserver leur historique.',
          409,
        );
      }
      await db.entreprise.delete({ where: { id: entreprise.id } });
      r.status(204).end();
    }),
  );

  router.get(
    '/chauffeurs',
    asyncRoute(async (q, r) => {
      const includeInactive = q.query.inclureInactifs === 'true';
      if (includeInactive && (q as AuthRequest).user?.role !== 'ADMIN') {
        throw new ApiError('Vous n’avez pas les droits pour consulter les comptes retirés.', 403);
      }
      r.json(
        await db.chauffeur.findMany({
          where: includeInactive ? undefined : { actif: true, entreprise: { actif: true } },
          include: {
            entreprise: true,
            soldes: { include: { carburant: true }, orderBy: { carburant: { nom: 'asc' } } },
          },
          orderBy: [{ entreprise: { nom: 'asc' } }, { nom: 'asc' }],
        }),
      );
    }),
  );
  router.post(
    '/chauffeurs',
    asyncRoute(async (q, r) => {
      const input = z
        .object({
          entrepriseId: z.string().min(1),
          nom: text(2, 120),
          telephone: text(5, 40),
          plaque: text(2, 30),
          marque: text(2, 80),
        })
        .parse(q.body);
      const entreprise = await db.entreprise.findUnique({
        where: { id: input.entrepriseId },
        select: { actif: true },
      });
      if (!entreprise?.actif)
        throw new ApiError('Cette entreprise est archivée ou introuvable.', 409);
      r.status(201).json(await db.chauffeur.create({ data: input, include: { entreprise: true } }));
    }),
  );
  router.patch(
    '/chauffeurs/:id',
    asyncRoute(async (q, r) => {
      const input = z
        .object({
          entrepriseId: z.string().min(1).optional(),
          nom: text(2, 120).optional(),
          telephone: text(5, 40).optional(),
          plaque: text(2, 30).optional(),
          marque: text(2, 80).optional(),
          actif: z.boolean().optional(),
        })
        .strict()
        .parse(q.body);
      if (input.actif !== undefined && q.user?.role !== 'ADMIN') {
        throw new ApiError('Seul un administrateur peut activer ou désactiver un compte.', 403);
      }
      const actor = auditActor(q);
      const updated = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Chauffeur" WHERE "id" = ${q.params.id} FOR UPDATE`;
        const before = await tx.chauffeur.findUnique({
          where: { id: q.params.id },
          include: { entreprise: true },
        });
        if (!before) throw new ApiError('Compte chauffeur introuvable.', 404);

        const entrepriseId = input.entrepriseId ?? before.entrepriseId;
        if (entrepriseId !== before.entrepriseId) {
          const entreprise = await tx.entreprise.findUnique({
            where: { id: entrepriseId },
            select: { actif: true },
          });
          if (!entreprise?.actif)
            throw new ApiError('L’entreprise choisie est archivée ou introuvable.', 409);
        }
        const plaque = input.plaque ?? before.plaque;
        if (entrepriseId !== before.entrepriseId || plaque !== before.plaque) {
          const duplicate = await tx.chauffeur.findFirst({
            where: { entrepriseId, plaque, id: { not: before.id } },
            select: { nom: true },
          });
          if (duplicate) {
            throw new ApiError(
              `La plaque ${plaque} est déjà attribuée à ${duplicate.nom} dans cette entreprise.`,
              409,
            );
          }
        }

        const after = await tx.chauffeur.update({
          where: { id: before.id },
          data: { ...input, entrepriseId, plaque },
          include: {
            entreprise: true,
            soldes: { include: { carburant: true }, orderBy: { carburant: { nom: 'asc' } } },
          },
        });
        await tx.journalModification.create({
          data: {
            entite: 'CHAUFFEUR',
            entiteId: before.id,
            action: 'MODIFICATION',
            ...actor,
            avant: auditSnapshot(before),
            apres: auditSnapshot({ ...after, soldes: undefined }),
          },
        });
        return after;
      });
      r.json(updated);
    }),
  );
  router.delete(
    '/chauffeurs/:id',
    requireRole('ADMIN'),
    asyncRoute(async (q, r) => {
      await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "Chauffeur" WHERE "id" = ${q.params.id} FOR UPDATE`;
        const chauffeur = await tx.chauffeur.findUniqueOrThrow({
          where: { id: q.params.id },
          include: {
            entreprise: { select: { nom: true } },
            soldes: { select: { quantite: true } },
          },
        });
        const hasFinancialBalance =
          Number(chauffeur.soldeUSD) !== 0 || Number(chauffeur.soldeCDF) !== 0;
        const hasFuelBalance = chauffeur.soldes.some((balance) => Number(balance.quantite) !== 0);
        if (hasFinancialBalance || hasFuelBalance) {
          throw new ApiError(
            'Suppression impossible : le compte doit avoir un solde financier et un solde carburant à zéro.',
            409,
          );
        }
        await tx.vente.updateMany({
          where: { chauffeurId: chauffeur.id },
          data: {
            clientNom: chauffeur.nom,
            clientTelephone: chauffeur.telephone,
            clientPlaque: chauffeur.plaque,
            clientMarque: chauffeur.marque,
            clientEntreprise: chauffeur.entreprise.nom,
            chauffeurId: null,
          },
        });
        await tx.mouvementCompte.updateMany({
          where: { chauffeurId: chauffeur.id },
          data: {
            chauffeurNom: chauffeur.nom,
            entrepriseNom: chauffeur.entreprise.nom,
            chauffeurTelephone: chauffeur.telephone,
            chauffeurPlaque: chauffeur.plaque,
            chauffeurMarque: chauffeur.marque,
            chauffeurId: null,
          },
        });
        await tx.mouvementStock.updateMany({
          where: { chauffeurId: chauffeur.id },
          data: {
            chauffeurNom: chauffeur.nom,
            entrepriseNom: chauffeur.entreprise.nom,
            chauffeurPlaque: chauffeur.plaque,
            chauffeurId: null,
          },
        });
        await tx.soldeChauffeurCarburant.deleteMany({ where: { chauffeurId: chauffeur.id } });
        await tx.chauffeur.delete({ where: { id: chauffeur.id } });
      });
      r.status(204).end();
    }),
  );
  router.get(
    '/chauffeurs/:id/mouvements',
    asyncRoute(async (q, r) => {
      const pagination = paginationFromQuery(q.query) ?? { page: 1, pageSize: 50 };
      const carburantId = q.query.carburantId;
      if (
        carburantId !== undefined &&
        (typeof carburantId !== 'string' || carburantId.length > 64)
      ) {
        throw new ApiError('Le type de carburant sélectionné est invalide.', 400);
      }
      const debut = dateFromQuery(q.query.debut);
      const fin = dateFromQuery(q.query.fin, true);
      if (debut && fin && debut > fin) {
        throw new ApiError('La date de début doit précéder la date de fin.', 400);
      }

      const where = {
        chauffeurId: q.params.id,
        ...(carburantId ? { carburantId } : {}),
        ...(debut || fin
          ? { date: { ...(debut ? { gte: debut } : {}), ...(fin ? { lte: fin } : {}) } }
          : {}),
      };
      const [data, totalCount] = await db.$transaction([
        db.mouvementCompte.findMany({
          where,
          // Première page = premier mouvement enregistré, puis progression vers le plus récent.
          orderBy: [{ date: 'asc' }, { creeLe: 'asc' }, { id: 'asc' }],
          skip: (pagination.page - 1) * pagination.pageSize,
          take: pagination.pageSize,
          include: { carburant: true, chauffeur: { include: { entreprise: true } } },
        }),
        db.mouvementCompte.count({ where }),
      ]);
      r.json({
        data,
        total: totalCount,
        page: pagination.page,
        pageSize: pagination.pageSize,
        totalPages: Math.ceil(totalCount / pagination.pageSize),
      });
    }),
  );
  router.post(
    '/chauffeurs/:id/approvisionnements',
    asyncRoute(async (q, r) => {
      const input = fundingInput.parse(q.body);
      const idempotencyKey = parseIdempotencyKey(q.get('Idempotency-Key'));
      const requestHash = hashRequest({ chauffeurId: q.params.id, ...input });
      const findPreviousFunding = () =>
        db.mouvementCompte.findUnique({
          where: { idempotencyKey },
          include: { chauffeur: { include: { entreprise: true } }, carburant: true },
        });
      const replay = (previous: NonNullable<Awaited<ReturnType<typeof findPreviousFunding>>>) => {
        if (previous.requestHash !== requestHash)
          throw new ApiError('Cette clé a déjà été utilisée pour un autre approvisionnement.', 409);
        return r.status(200).json({
          chauffeur: previous.chauffeur,
          carburant: previous.carburant,
          soldeAvantLitres: Number(previous.soldeLitres || 0) - Number(previous.quantite || 0),
          soldeLitres: previous.soldeLitres,
          mouvement: previous,
        });
      };
      const previous = await findPreviousFunding();
      if (previous) return replay(previous);

      try {
        const result = await db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT "id" FROM "Chauffeur" WHERE "id" = ${q.params.id} FOR UPDATE`;
            await tx.$queryRaw`SELECT "id" FROM "Carburant" WHERE "id" = ${input.carburantId} FOR UPDATE`;
            return applyFunding(tx, q.params.id, input, { idempotencyKey, requestHash });
          },
          { maxWait: 10_000, timeout: 20_000 },
        );
        return r.status(201).json(result);
      } catch (error) {
        if (isUniqueConstraintError(error)) {
          const retry = await findPreviousFunding();
          if (retry) return replay(retry);
        }
        throw error;
      }
    }),
  );

  /** Verrouille et charge un approvisionnement encore actif du chauffeur. */
  async function lockFunding(
    tx: Prisma.TransactionClient,
    chauffeurId: string,
    mouvementId: string,
  ) {
    await tx.$queryRaw`SELECT "id" FROM "Chauffeur" WHERE "id" = ${chauffeurId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "MouvementCompte" WHERE "id" = ${mouvementId} FOR UPDATE`;
    const mouvement = await tx.mouvementCompte.findUnique({
      where: { id: mouvementId },
      include: { carburant: true },
    });
    if (
      !mouvement ||
      mouvement.chauffeurId !== chauffeurId ||
      mouvement.type !== 'APPROVISIONNEMENT'
    ) {
      throw new ApiError('Approvisionnement introuvable pour ce chauffeur.', 404);
    }
    if (mouvement.annuleLe) {
      throw new ApiError('Cet approvisionnement a déjà été annulé ou corrigé.', 409);
    }
    const chauffeur = await tx.chauffeur.findUniqueOrThrow({
      where: { id: chauffeurId },
      select: { nom: true, plaque: true },
    });
    return { mouvement, chauffeur };
  }

  const fundingLabel = (value: Date) => value.toLocaleDateString('fr-FR', { timeZone: 'UTC' });

  router.patch(
    '/chauffeurs/:id/approvisionnements/:mouvementId',
    asyncRoute(async (q, r) => {
      const input = fundingInput.parse(q.body);
      const actor = auditActor(q);
      const result = await db.$transaction(
        async (tx) => {
          const { mouvement, chauffeur } = await lockFunding(tx, q.params.id, q.params.mouvementId);
          const fuelIds = [...new Set([mouvement.carburantId!, input.carburantId])].sort();
          for (const fuelId of fuelIds) {
            await tx.$queryRaw`SELECT "id" FROM "Carburant" WHERE "id" = ${fuelId} FOR UPDATE`;
          }
          await reverseFunding(
            tx,
            mouvement,
            `Correction de l’approvisionnement du ${fundingLabel(mouvement.date)} — annulation de l’ancienne valeur`,
          );
          const applied = await applyFunding(tx, q.params.id, input);
          await tx.journalModification.create({
            data: {
              entite: 'APPROVISIONNEMENT',
              entiteId: mouvement.id,
              action: 'MODIFICATION',
              ...actor,
              avant: fundingSnapshot(mouvement, chauffeur),
              apres: fundingSnapshot(
                { ...applied.mouvement, carburant: applied.carburant },
                chauffeur,
              ),
            },
          });
          return applied;
        },
        { maxWait: 10_000, timeout: 20_000 },
      );
      r.json(result);
    }),
  );
  router.delete(
    '/chauffeurs/:id/approvisionnements/:mouvementId',
    asyncRoute(async (q, r) => {
      const actor = auditActor(q);
      await db.$transaction(
        async (tx) => {
          const { mouvement, chauffeur } = await lockFunding(tx, q.params.id, q.params.mouvementId);
          await tx.$queryRaw`SELECT "id" FROM "Carburant" WHERE "id" = ${mouvement.carburantId} FOR UPDATE`;
          await reverseFunding(
            tx,
            mouvement,
            `Annulation de l’approvisionnement du ${fundingLabel(mouvement.date)}`,
          );
          await tx.journalModification.create({
            data: {
              entite: 'APPROVISIONNEMENT',
              entiteId: mouvement.id,
              action: 'SUPPRESSION',
              ...actor,
              avant: fundingSnapshot(mouvement, chauffeur),
              apres: {},
            },
          });
        },
        { maxWait: 10_000, timeout: 20_000 },
      );
      r.status(204).end();
    }),
  );

  return router;
}
