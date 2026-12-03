-- Le solde CDF des mouvements de compte était divisé par le taux au lieu d'être multiplié.
-- "tauxUtilise" vaut USD→CDF (ex. 2800) pour une opération en USD et CDF→USD (1/2800) en CDF :
-- on retrouve donc le nombre de CDF pour 1 USD selon la devise, puis on multiplie le solde USD.
-- Recalcul idempotent : les lignes déjà correctes gardent la même valeur.
UPDATE "MouvementCompte"
SET "soldeCDF" = ROUND(
  "soldeUSD" * CASE WHEN "devise" = 'USD' THEN "tauxUtilise" ELSE 1 / "tauxUtilise" END,
  2
)
WHERE "tauxUtilise" > 0;
