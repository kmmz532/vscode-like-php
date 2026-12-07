<?php
// fgets(STDIN) で入力待ちになるには、ブラウザがSharedArrayBufferを使えること（cross-origin isolation）が必要。
// 使えない環境では、パイプかリダイレクトで渡す:  echo 3 | likephp sample/stdin.php
echo 'Number: ';
$n = (int) trim(fgets(STDIN));
echo "{$n} squared is " . ($n * $n) . "\n";
