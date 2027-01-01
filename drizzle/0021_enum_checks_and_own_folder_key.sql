ALTER TABLE "user_sources" DROP CONSTRAINT "user_sources_parent_id_user_folders_id_fk";--> statement-breakpoint
-- The app always refused to file a feed in another user's folder. A row that
-- got there some other way moves to its owner's top level.
UPDATE "user_sources" SET "parent_id" = NULL
  FROM "user_folders"
  WHERE "user_folders"."id" = "user_sources"."parent_id"
    AND "user_folders"."user_id" <> "user_sources"."user_id";--> statement-breakpoint
ALTER TABLE "user_folders" ADD CONSTRAINT "user_folders_id_user_id_unique" UNIQUE("id","user_id");--> statement-breakpoint
ALTER TABLE "user_sources" ADD CONSTRAINT "user_sources_own_folder_fk" FOREIGN KEY ("parent_id","user_id") REFERENCES "public"."user_folders"("id","user_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_kind_valid" CHECK ("sources"."kind" IN ('feed', 'email', 'websub'));--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_last_fetch_trigger_valid" CHECK ("sources"."last_fetch_trigger" IN ('poll', 'manual', 'websub-push', 'email'));--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_websub_status_valid" CHECK ("sources"."websub_status" IN ('none', 'pending', 'verified', 'failed'));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_status_valid" CHECK ("users"."status" IN ('active', 'inactive'));
