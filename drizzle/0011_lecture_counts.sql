ALTER TABLE `lectures` ADD `flashcards_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `lectures` ADD `mcqs_count` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
UPDATE `lectures` SET
  `flashcards_count` = (SELECT count(*) FROM `flashcards` WHERE `flashcards`.`lecture_id` = `lectures`.`id`),
  `mcqs_count` = (SELECT count(*) FROM `mcqs` WHERE `mcqs`.`lecture_id` = `lectures`.`id`);--> statement-breakpoint
CREATE TRIGGER `flashcards_increment_lecture_count` AFTER INSERT ON `flashcards`
BEGIN
  UPDATE `lectures` SET `flashcards_count` = `flashcards_count` + 1 WHERE `id` = NEW.`lecture_id`;
END;--> statement-breakpoint
CREATE TRIGGER `flashcards_decrement_lecture_count` AFTER DELETE ON `flashcards`
BEGIN
  UPDATE `lectures` SET `flashcards_count` = MAX(0, `flashcards_count` - 1) WHERE `id` = OLD.`lecture_id`;
END;--> statement-breakpoint
CREATE TRIGGER `flashcards_move_lecture_count` AFTER UPDATE OF `lecture_id` ON `flashcards`
WHEN OLD.`lecture_id` != NEW.`lecture_id`
BEGIN
  UPDATE `lectures` SET `flashcards_count` = MAX(0, `flashcards_count` - 1) WHERE `id` = OLD.`lecture_id`;
  UPDATE `lectures` SET `flashcards_count` = `flashcards_count` + 1 WHERE `id` = NEW.`lecture_id`;
END;--> statement-breakpoint
CREATE TRIGGER `mcqs_increment_lecture_count` AFTER INSERT ON `mcqs`
BEGIN
  UPDATE `lectures` SET `mcqs_count` = `mcqs_count` + 1 WHERE `id` = NEW.`lecture_id`;
END;--> statement-breakpoint
CREATE TRIGGER `mcqs_decrement_lecture_count` AFTER DELETE ON `mcqs`
BEGIN
  UPDATE `lectures` SET `mcqs_count` = MAX(0, `mcqs_count` - 1) WHERE `id` = OLD.`lecture_id`;
END;--> statement-breakpoint
CREATE TRIGGER `mcqs_move_lecture_count` AFTER UPDATE OF `lecture_id` ON `mcqs`
WHEN OLD.`lecture_id` != NEW.`lecture_id`
BEGIN
  UPDATE `lectures` SET `mcqs_count` = MAX(0, `mcqs_count` - 1) WHERE `id` = OLD.`lecture_id`;
  UPDATE `lectures` SET `mcqs_count` = `mcqs_count` + 1 WHERE `id` = NEW.`lecture_id`;
END;
