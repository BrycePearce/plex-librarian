CREATE TABLE `missing_tv_scopes` (
	`instance` integer NOT NULL,
	`library` text NOT NULL,
	`sync` integer NOT NULL,
	`fingerprint` text NOT NULL,
	`complete` integer NOT NULL,
	`checked` integer,
	`reason` text NOT NULL,
	PRIMARY KEY(`instance`, `library`),
	FOREIGN KEY (`instance`) REFERENCES `arr_instances`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `missing_tv_stage` (
	`sync` integer NOT NULL,
	`library` text NOT NULL,
	`rating` text NOT NULL,
	`parent` text,
	`tvdb` integer,
	`season` integer,
	`episode` integer,
	`file_backed` integer NOT NULL,
	PRIMARY KEY(`sync`, `library`, `rating`)
);
--> statement-breakpoint
CREATE INDEX `missing_tv_identity` ON `missing_tv_stage` (`sync`,`library`,`parent`,`tvdb`);--> statement-breakpoint
ALTER TABLE `missing_queue_incidents` ADD `series` integer;--> statement-breakpoint
ALTER TABLE `missing_queue_incidents` ADD `download` text;--> statement-breakpoint
ALTER TABLE `missing_queue_incidents` ADD `verification` text;--> statement-breakpoint
ALTER TABLE `missing_queue_stage` ADD `download` text;