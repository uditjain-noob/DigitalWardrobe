DROP INDEX "item_tags_tag_id_idx";--> statement-breakpoint
CREATE INDEX "item_tags_tag_id_item_id_idx" ON "item_tags" USING btree ("tag_id","item_id");--> statement-breakpoint
CREATE INDEX "items_user_id_created_at_id_active_idx" ON "items" USING btree ("user_id","created_at","id") WHERE "items"."archived_at" is null;