-- Un solo bloque transaccional, incluso si dos despliegues arrancan a la vez.
DO $migration$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('konnect'), hashtext('crear-tabla-contratos'));

    IF to_regclass('public."Contract"') IS NOT NULL THEN
        RETURN;
    END IF;

    CREATE TABLE public."Contract" (
        "id" TEXT PRIMARY KEY,
        "fileName" TEXT NOT NULL,
        "pdf" BYTEA NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "companyId" TEXT REFERENCES public."Company"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
        "creatorId" TEXT REFERENCES public."Creator"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
        "campaignId" TEXT REFERENCES public."Campaign"("id") ON DELETE SET NULL ON UPDATE CASCADE,
        CONSTRAINT "Contract_contraparte_check" CHECK (num_nonnulls("companyId", "creatorId") = 1)
    );

    CREATE INDEX "Contract_companyId_idx" ON public."Contract"("companyId");
    CREATE INDEX "Contract_creatorId_idx" ON public."Contract"("creatorId");
    CREATE INDEX "Contract_campaignId_idx" ON public."Contract"("campaignId");
END;
$migration$;
