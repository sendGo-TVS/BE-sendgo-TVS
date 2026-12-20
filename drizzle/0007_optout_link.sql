ALTER TABLE "campaign_recipients" ADD COLUMN "optout_token" text;--> statement-breakpoint
ALTER TABLE "campaigns" ADD COLUMN "optout_text" text;--> statement-breakpoint
ALTER TABLE "campaign_recipients" ADD CONSTRAINT "campaign_recipients_optout_token_unique" UNIQUE("optout_token");