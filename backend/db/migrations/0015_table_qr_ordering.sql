ALTER TABLE "dining_tables" ADD COLUMN "qr_token" text;
--> statement-breakpoint
CREATE UNIQUE INDEX "dining_tables_qr_token_unique" ON "dining_tables" USING btree ("qr_token");
