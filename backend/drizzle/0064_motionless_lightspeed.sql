CREATE TABLE `missing_queue_checks` (
	`instance_id` integer PRIMARY KEY NOT NULL,
	`generation` text NOT NULL,
	`revision` integer NOT NULL,
	`attempted_at` integer NOT NULL,
	`completed_at` integer,
	`status` text NOT NULL,
	FOREIGN KEY (`instance_id`) REFERENCES `arr_instances`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE TABLE `missing_queue_incidents` (
	`instance_id` integer NOT NULL,
	`group_key` text NOT NULL,
	`title` text NOT NULL,
	`warning` text NOT NULL,
	`members` text NOT NULL,
	`first_seen` integer NOT NULL,
	`last_seen` integer NOT NULL,
	`dismissed` integer DEFAULT 0 NOT NULL,
	`cleared_at` integer,
	PRIMARY KEY(`instance_id`, `group_key`),
	FOREIGN KEY (`instance_id`) REFERENCES `arr_instances`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `missing_queue_active` ON `missing_queue_incidents` (`instance_id`,`cleared_at`,`title`);--> statement-breakpoint
CREATE TABLE `missing_queue_stage` (
	`instance_id` integer NOT NULL,
	`row_id` integer NOT NULL,
	`group_key` text,
	`title` text,
	`warning` text,
	`owner` integer,
	`series` integer,
	PRIMARY KEY(`instance_id`, `row_id`),
	FOREIGN KEY (`instance_id`) REFERENCES `arr_instances`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `missing_queue_stage_group` ON `missing_queue_stage` (`instance_id`,`group_key`);