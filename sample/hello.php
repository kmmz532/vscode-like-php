<?php
// likephp sample/hello.php [名前...]
$names = array_slice($argv, 1) ?: ['world'];
foreach ($names as $name) {
    echo "Hello, {$name}! (PHP " . PHP_VERSION . ")\n";
}
