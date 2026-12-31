CREATE TABLE `table_counts` (
	`table_name` text PRIMARY KEY NOT NULL,
	`row_count` integer DEFAULT 0 NOT NULL,
	CONSTRAINT "table_counts_nonnegative" CHECK("table_counts"."row_count" >= 0)
);--> statement-breakpoint
INSERT INTO `table_counts` (`table_name`, `row_count`) VALUES
  ('lectures', (SELECT count(*) FROM `lectures`)),
  ('modules', (SELECT count(*) FROM `modules`))
ON CONFLICT(`table_name`) DO UPDATE SET `row_count` = excluded.`row_count`;--> statement-breakpoint
CREATE TRIGGER `lectures_increment_table_count` AFTER INSERT ON `lectures`
BEGIN
  INSERT INTO `table_counts` (`table_name`, `row_count`) VALUES ('lectures', 1)
  ON CONFLICT(`table_name`) DO UPDATE SET `row_count` = `row_count` + 1;
END;--> statement-breakpoint
CREATE TRIGGER `lectures_decrement_table_count` AFTER DELETE ON `lectures`
BEGIN
  UPDATE `table_counts` SET `row_count` = MAX(0, `row_count` - 1) WHERE `table_name` = 'lectures';
END;--> statement-breakpoint
CREATE TRIGGER `modules_increment_table_count` AFTER INSERT ON `modules`
BEGIN
  INSERT INTO `table_counts` (`table_name`, `row_count`) VALUES ('modules', 1)
  ON CONFLICT(`table_name`) DO UPDATE SET `row_count` = `row_count` + 1;
END;--> statement-breakpoint
CREATE TRIGGER `modules_decrement_table_count` AFTER DELETE ON `modules`
BEGIN
  UPDATE `table_counts` SET `row_count` = MAX(0, `row_count` - 1) WHERE `table_name` = 'modules';
END;
