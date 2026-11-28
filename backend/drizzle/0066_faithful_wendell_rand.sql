DROP INDEX `missing_tv_identity`;--> statement-breakpoint
CREATE INDEX `missing_tv_identity` ON `missing_tv_stage` (`sync`,`library`,`tvdb`,`parent`);