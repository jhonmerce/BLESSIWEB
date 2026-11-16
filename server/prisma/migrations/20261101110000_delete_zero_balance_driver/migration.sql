ALTER TABLE "Vente"
ADD COLUMN "clientEntreprise" TEXT;

ALTER TABLE "MouvementCompte"
ADD COLUMN "chauffeurNom" TEXT,
ADD COLUMN "entrepriseNom" TEXT,
ADD COLUMN "chauffeurTelephone" TEXT,
ADD COLUMN "chauffeurPlaque" TEXT,
ADD COLUMN "chauffeurMarque" TEXT;

ALTER TABLE "MouvementCompte"
DROP CONSTRAINT "MouvementCompte_chauffeurId_fkey",
ALTER COLUMN "chauffeurId" DROP NOT NULL,
ADD CONSTRAINT "MouvementCompte_chauffeurId_fkey"
  FOREIGN KEY ("chauffeurId") REFERENCES "Chauffeur"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;

ALTER TABLE "MouvementStock"
ADD COLUMN "chauffeurNom" TEXT,
ADD COLUMN "entrepriseNom" TEXT,
ADD COLUMN "chauffeurPlaque" TEXT;

ALTER TABLE "MouvementStock"
DROP CONSTRAINT "MouvementStock_chauffeurId_fkey",
ADD CONSTRAINT "MouvementStock_chauffeurId_fkey"
  FOREIGN KEY ("chauffeurId") REFERENCES "Chauffeur"("id")
  ON DELETE SET NULL ON UPDATE CASCADE;
