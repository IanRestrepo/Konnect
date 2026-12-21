-- Tablas de las conexiones con Claude (MCP). Mismo patrón que los contratos:
-- un solo bloque transaccional, que no hace nada si ya se ejecutó.
DO $migration$
BEGIN
    PERFORM pg_advisory_xact_lock(hashtext('konnect'), hashtext('crear-tablas-conexiones'));

    -- La última que se crea: si existe, el bloque entero ya pasó.
    IF to_regclass('public."McpToken"') IS NOT NULL THEN
        RETURN;
    END IF;

    CREATE TYPE public."McpConnectionKind" AS ENUM ('oauth', 'llave');
    CREATE TYPE public."McpConnectionLevel" AS ENUM ('lectura', 'completo');
    CREATE TYPE public."McpTokenKind" AS ENUM ('acceso', 'refresco', 'llave');

    CREATE TABLE public."McpClient" (
        "id" TEXT NOT NULL,
        "name" TEXT NOT NULL DEFAULT '',
        "redirectUris" TEXT[],
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "McpClient_pkey" PRIMARY KEY ("id")
    );

    CREATE TABLE public."McpAuthCode" (
        "id" TEXT NOT NULL,
        "codeHash" TEXT NOT NULL,
        "clientId" TEXT NOT NULL,
        "userId" TEXT NOT NULL,
        "redirectUri" TEXT NOT NULL,
        "codeChallenge" TEXT NOT NULL,
        "level" public."McpConnectionLevel" NOT NULL,
        "resource" TEXT NOT NULL DEFAULT '',
        "expiresAt" TIMESTAMP(3) NOT NULL,
        "usedAt" TIMESTAMP(3),
        "connectionId" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "McpAuthCode_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "McpAuthCode_clientId_fkey" FOREIGN KEY ("clientId")
            REFERENCES public."McpClient"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "McpAuthCode_userId_fkey" FOREIGN KEY ("userId")
            REFERENCES public."User"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );

    CREATE TABLE public."McpConnection" (
        "id" TEXT NOT NULL,
        "userId" TEXT NOT NULL,
        "kind" public."McpConnectionKind" NOT NULL,
        "level" public."McpConnectionLevel" NOT NULL,
        "name" TEXT NOT NULL,
        "clientId" TEXT,
        "lastUsedAt" TIMESTAMP(3),
        "revokedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "McpConnection_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "McpConnection_userId_fkey" FOREIGN KEY ("userId")
            REFERENCES public."User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "McpConnection_clientId_fkey" FOREIGN KEY ("clientId")
            REFERENCES public."McpClient"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );

    CREATE TABLE public."McpToken" (
        "id" TEXT NOT NULL,
        "connectionId" TEXT NOT NULL,
        "kind" public."McpTokenKind" NOT NULL,
        "hash" TEXT NOT NULL,
        "last4" TEXT NOT NULL DEFAULT '',
        "expiresAt" TIMESTAMP(3),
        "replacedAt" TIMESTAMP(3),
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "McpToken_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "McpToken_connectionId_fkey" FOREIGN KEY ("connectionId")
            REFERENCES public."McpConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );

    CREATE INDEX "McpClient_createdAt_idx" ON public."McpClient"("createdAt");

    CREATE UNIQUE INDEX "McpAuthCode_codeHash_key" ON public."McpAuthCode"("codeHash");
    CREATE INDEX "McpAuthCode_clientId_idx" ON public."McpAuthCode"("clientId");
    CREATE INDEX "McpAuthCode_userId_idx" ON public."McpAuthCode"("userId");
    CREATE INDEX "McpAuthCode_expiresAt_idx" ON public."McpAuthCode"("expiresAt");

    CREATE INDEX "McpConnection_userId_idx" ON public."McpConnection"("userId");
    CREATE INDEX "McpConnection_clientId_idx" ON public."McpConnection"("clientId");
    CREATE INDEX "McpConnection_createdAt_idx" ON public."McpConnection"("createdAt");

    CREATE UNIQUE INDEX "McpToken_hash_key" ON public."McpToken"("hash");
    CREATE INDEX "McpToken_connectionId_idx" ON public."McpToken"("connectionId");
    CREATE INDEX "McpToken_expiresAt_idx" ON public."McpToken"("expiresAt");
END;
$migration$;
