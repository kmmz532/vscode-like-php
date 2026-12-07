<?php
// ワークスペースのファイルを読み書きする。実行が終わると、変更が実際のファイルに反映される。
require __DIR__ . '/lib/greeting.php';

$out = __DIR__ . '/output';
@mkdir($out);
file_put_contents($out . '/greeting.txt', greeting('Like-PHP') . "\n");
echo file_get_contents($out . '/greeting.txt');
echo 'Files in output/: ' . implode(', ', array_diff(scandir($out), ['.', '..'])) . "\n";
