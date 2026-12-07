<?php
// readline() は、どの環境でもターミナルから1行ずつ入力できる。
$name = readline('Name: ');
$age = (int) readline('Age: ');
echo "Hello, {$name}. Next year you will be " . ($age + 1) . ".\n";
