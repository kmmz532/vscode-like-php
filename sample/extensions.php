<?php
// 設定 likephp.extensions に ["mbstring", "sqlite3"] を入れて実行する。
echo mb_strtoupper('straße'), "\n";
$db = new SQLite3(':memory:');
$db->exec('CREATE TABLE t (n INTEGER)');
$db->exec('INSERT INTO t VALUES (40), (2)');
echo 'sum = ', $db->querySingle('SELECT SUM(n) FROM t'), "\n";
