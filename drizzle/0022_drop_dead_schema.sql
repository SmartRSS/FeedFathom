-- The release before this one stopped using all of these.
DROP TABLE "opml_imports";--> statement-breakpoint
DROP TABLE "user_source_settings";--> statement-breakpoint
DROP INDEX IF EXISTS "articles_published_id_idx";--> statement-breakpoint
ALTER TABLE "sources" DROP COLUMN "updated_at";--> statement-breakpoint
ALTER TABLE "users" DROP COLUMN "updated_at";
