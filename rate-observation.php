<?php
// Strict, anonymous numeric observations. No cookies, IP, UA, URLs or email.
// Private sibling directory: fail closed if the PHP user cannot create/write it.
if ($_SERVER['REQUEST_METHOD'] !== 'POST') {
    header('Allow: POST'); http_response_code(405); exit;
}
$body = file_get_contents('php://input', false, null, 0, 2049);
if (strlen($body) > 2048) { http_response_code(413); exit; }
$input = json_decode($body, true);
$keys = ['schemaVersion', 'reason', 'build', 'playbackSeconds', 'reserveLowSeconds',
    'currentReserveSeconds', 'correctionPpm', 'actualCorrectionPpm', 'rateImbalancePpm',
    'recovery', 'windowMinutes', 'observedMinutes'];
if (!is_array($input) || count($input) !== count($keys) || array_diff($keys, array_keys($input)) ||
    ($input['schemaVersion'] ?? null) !== 1 ||
    !in_array($input['reason'] ?? null, ['baseline', 'outlier'], true) ||
    !is_string($input['build'] ?? null) ||
    !preg_match('/^(?:[a-f0-9]{1,64}|local)(?:\.(?:[a-f0-9]{1,64}|local)){3}$/D', $input['build']) ||
    !in_array($input['recovery'] ?? null, ['disabled', 'baseline', 'recovery'], true) ||
    !in_array($input['windowMinutes'] ?? null, [120, 180, 240, 360], true)) {
    http_response_code(422); exit;
}
foreach (['playbackSeconds' => [43200, 31536000], 'reserveLowSeconds' => [0, 86400],
    'currentReserveSeconds' => [0, 86400], 'correctionPpm' => [-100000, 100000],
    'actualCorrectionPpm' => [-100000, 100000], 'rateImbalancePpm' => [-100000, 100000],
    'observedMinutes' => [10, $input['windowMinutes']]] as $key => $bounds) {
    $value = $input[$key];
    if ((!is_int($value) && !is_float($value)) || !is_finite((float)$value) ||
        $value < $bounds[0] || $value > $bounds[1] ||
        (!in_array($key, ['reserveLowSeconds', 'currentReserveSeconds'], true) && !is_int($value))) {
        http_response_code(422); exit;
    }
}
// Bound disk use to seven daily 1MiB files per installation. Never trust a
// client-supplied path, timestamp, header or identifier for storage decisions.
umask(0077);
$directory = dirname(__DIR__) . '/rate-observations-' . substr(hash('sha256', __DIR__), 0, 12);
$publicRoot = realpath($_SERVER['DOCUMENT_ROOT'] ?? __DIR__);
if (!$publicRoot || strpos($directory . '/', rtrim($publicRoot, '/') . '/') === 0 ||
    (!is_dir($directory) && !@mkdir($directory, 0700) && !is_dir($directory))) {
    http_response_code(503); exit;
}
$now = time();
foreach (glob($directory . '/????-??-??.jsonl') ?: [] as $old) {
    if (basename($old) < gmdate('Y-m-d', $now - 6 * 86400) . '.jsonl') @unlink($old);
}
$file = @fopen($directory . '/' . gmdate('Y-m-d', $now) . '.jsonl', 'ab');
if (!$file) { http_response_code(503); exit; }
$record = json_encode(['receivedAt' => gmdate('c', $now)] + $input, JSON_UNESCAPED_SLASHES) . "\n";
$ok = false;
if (flock($file, LOCK_EX)) {
    $size = fstat($file)['size'];
    if ($size + strlen($record) <= 1048576) $ok = fwrite($file, $record) === strlen($record);
    flock($file, LOCK_UN);
}
fclose($file);
http_response_code($ok ? 204 : 503);
