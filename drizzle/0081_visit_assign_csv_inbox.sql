-- 訪問割当て自動取込：Apps Script から送られた ZEST CSV（直近7日分だけ保存）
-- サーバーが初回利用時に CREATE TABLE IF NOT EXISTS で自動作成するため、手で流す必要はない
CREATE TABLE IF NOT EXISTS `visit_assign_csv_inbox` (
	`id` int AUTO_INCREMENT NOT NULL,
	`fileName` varchar(255) NOT NULL,
	`csvBase64` longtext NOT NULL,
	`receivedAt` bigint NOT NULL,
	CONSTRAINT `visit_assign_csv_inbox_id` PRIMARY KEY(`id`)
);
