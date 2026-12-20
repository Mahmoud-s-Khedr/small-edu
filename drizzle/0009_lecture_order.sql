CREATE INDEX `lectures_date_idx` ON `lectures` ("lecture_date" DESC);--> statement-breakpoint
CREATE INDEX `lectures_module_date_idx` ON `lectures` (`module_id`,"lecture_date" DESC);