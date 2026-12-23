DROP INDEX `lectures_module_idx`;--> statement-breakpoint
CREATE INDEX `lectures_module_subject_idx` ON `lectures` (`module_id`,`subject`);--> statement-breakpoint
DROP INDEX `mcq_choices_question_idx`;