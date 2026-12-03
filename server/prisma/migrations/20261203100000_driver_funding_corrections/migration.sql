-- Coût moyen station retenu lors de l'approvisionnement et date d'annulation éventuelle.
ALTER TABLE "MouvementCompte"
ADD COLUMN "coutUnitaireUSD" DECIMAL(16,6),
ADD COLUMN "annuleLe" TIMESTAMP(3);
