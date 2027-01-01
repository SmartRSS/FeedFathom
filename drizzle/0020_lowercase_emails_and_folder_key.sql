ALTER TABLE "user_sources" DROP CONSTRAINT "user_sources_parent_id_user_folders_id_fk";
--> statement-breakpoint
ALTER TABLE "user_sources" ADD CONSTRAINT "user_sources_parent_id_user_folders_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."user_folders"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
-- Two accounts whose emails differ only by case fail here on
-- users_email_unique: rename or delete one, then run the migration again.
UPDATE "users" SET "email" = lower("email") WHERE "email" <> lower("email");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_email_lowercase" CHECK ("users"."email" = lower("users"."email"));
