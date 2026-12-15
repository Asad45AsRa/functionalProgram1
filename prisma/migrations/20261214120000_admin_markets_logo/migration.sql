-- Admin market management: display name, logo and the human review ("verified") flag.
-- Markets are no longer chosen through the LAUNCH_SYMBOLS env variable: every Hyperliquid perpetual is stored
-- (disabled) and an admin verifies and enables the ones traders may use.
ALTER TABLE "Market" ADD COLUMN "displayName" TEXT;
ALTER TABLE "Market" ADD COLUMN "logoUrl" TEXT;
ALTER TABLE "Market" ADD COLUMN "isVerified" BOOLEAN NOT NULL DEFAULT false;

-- Markets that are already live were reviewed before this change, so they stay tradable.
UPDATE "Market" SET "isVerified" = true WHERE "isEnabled" = true;