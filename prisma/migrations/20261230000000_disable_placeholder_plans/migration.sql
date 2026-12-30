-- Only Elite, Breeze, Instant and Capital Your Way are sold. Existing accounts keep their plan rows.
UPDATE "Plan" SET "isActive" = false WHERE "productKey" IS NULL;