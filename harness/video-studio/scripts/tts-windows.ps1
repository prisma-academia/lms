<#
.SYNOPSIS
  Turns a lesson script's scene captions into narration WAVs with Windows SAPI (System.Speech).

.DESCRIPTION
  scene mode (default): writes public/audio/<slug>/scene-01.wav, scene-02.wav, ...
    The render CLI picks these up automatically, attaches one per scene and stretches each
    scene to max(durationSec, narration + 0.5s). Captions are then paced over the narration.
  single mode: writes public/audio/<slug>.wav, one track where each scene's narration is
    padded with silence to the scene's durationSec (speech longer than its scene is reported).

.EXAMPLE
  npm run tts -- -Script scripts/mcp-architecture-explainer.json
  npm run tts -- -Script scripts/mcp-architecture-explainer.json -Voice "Microsoft Zira Desktop" -Rate 1
  npm run tts -- -ListVoices
#>
param(
  [string]$Script,
  [ValidateSet('scene', 'single')][string]$Mode = 'scene',
  [string]$Voice,
  [ValidateRange(-10, 10)][int]$Rate = 0,
  [int]$SampleRate = 22050,
  [switch]$ListVoices
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer

if ($ListVoices) {
  $synth.GetInstalledVoices() | Where-Object { $_.Enabled } | ForEach-Object {
    $i = $_.VoiceInfo
    '{0}  ({1}, {2})' -f $i.Name, $i.Culture, $i.Gender
  }
  return
}
if (-not $Script) { throw 'Pass -Script scripts/<slug>.json (or -ListVoices).' }

$studio = Split-Path -Parent $PSScriptRoot
$scriptPath = if (Test-Path $Script) { (Resolve-Path $Script).Path } else { Join-Path $studio $Script }
if (-not (Test-Path $scriptPath)) { throw "Script not found: $Script" }
$slug = [IO.Path]::GetFileNameWithoutExtension($scriptPath)
$lesson = Get-Content -Raw -Encoding UTF8 $scriptPath | ConvertFrom-Json

if ($Voice) { $synth.SelectVoice($Voice) }
$synth.Rate = $Rate
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo($SampleRate, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
$byteRate = $SampleRate * 2

# Spoken form of a caption: read symbols the way a narrator would.
function Get-SpokenText([string]$text) {
  $t = $text -replace '\btools/list\b', 'tools list' -replace '\btools/call\b', 'tools call' -replace '\bresources/read\b', 'resources read' -replace '\bprompts/get\b', 'prompts get'
  $t = $t -replace '_meta', 'meta' -replace '\bJSON-RPC\b', 'JSON RPC' -replace '\bstdio\b', 'standard I O' -replace '\bstdout\b', 'standard out' -replace '\bSSE\b', 'S S E'
  $t = $t -replace '\b2026-07-28\b', 'July 28th, 2026' -replace '\bOAuth\b', 'O Auth' -replace '\bPKCE\b', 'P K C E' -replace '\bisError\b', 'is error' -replace '\bLLM\b', 'L L M'
  return $t
}

function Write-Wav([string]$path, [byte[]]$pcm) {
  $fs = [IO.File]::Create($path)
  $bw = New-Object IO.BinaryWriter($fs)
  $bw.Write([Text.Encoding]::ASCII.GetBytes('RIFF')); $bw.Write([int](36 + $pcm.Length)); $bw.Write([Text.Encoding]::ASCII.GetBytes('WAVE'))
  $bw.Write([Text.Encoding]::ASCII.GetBytes('fmt ')); $bw.Write([int]16); $bw.Write([int16]1); $bw.Write([int16]1)
  $bw.Write([int]$SampleRate); $bw.Write([int]$byteRate); $bw.Write([int16]2); $bw.Write([int16]16)
  $bw.Write([Text.Encoding]::ASCII.GetBytes('data')); $bw.Write([int]$pcm.Length); $bw.Write($pcm)
  $bw.Close()
}

function Get-Pcm([string]$text) {
  $ms = New-Object IO.MemoryStream
  $synth.SetOutputToAudioStream($ms, $format)
  if ($text.Trim()) { $synth.Speak($text) }
  $synth.SetOutputToNull()
  return , $ms.ToArray()
}

$audioRoot = Join-Path $studio 'public\audio'
$i = 0
if ($Mode -eq 'scene') {
  $dir = Join-Path $audioRoot $slug
  if (Test-Path $dir) { Remove-Item -Recurse -Force $dir }
  New-Item -ItemType Directory -Force $dir | Out-Null
  foreach ($scene in $lesson.scenes) {
    $i++
    $pcm = Get-Pcm (Get-SpokenText $scene.caption)
    $file = Join-Path $dir ('scene-{0:D2}.wav' -f $i)
    Write-Wav $file $pcm
    $sec = $pcm.Length / $byteRate
    $fit = [math]::Round($sec + 0.5, 1)
    $note = if ($fit -gt $scene.durationSec) { "  -> scene will stretch to ${fit}s" } else { '' }
    '{0,2}. {1,-8} {2,5:N1}s narration / {3}s scene{4}' -f $i, $scene.type, $sec, $scene.durationSec, $note
  }
  "Wrote $i WAVs to $dir. Render with: npm run render -- scripts/$slug.json"
} else {
  $all = New-Object IO.MemoryStream
  foreach ($scene in $lesson.scenes) {
    $i++
    $pcm = Get-Pcm (Get-SpokenText $scene.caption)
    $target = [int]([math]::Round($scene.durationSec * $SampleRate)) * 2
    $all.Write($pcm, 0, [math]::Min($pcm.Length, $target))
    if ($pcm.Length -gt $target) { Write-Warning ("scene {0}: narration {1:N1}s is longer than the scene ({2}s) and was cut; use scene mode or raise durationSec" -f $i, ($pcm.Length / $byteRate), $scene.durationSec) }
    elseif ($pcm.Length -lt $target) { $pad = New-Object byte[] ($target - $pcm.Length); $all.Write($pad, 0, $pad.Length) }
  }
  New-Item -ItemType Directory -Force $audioRoot | Out-Null
  $file = Join-Path $audioRoot "$slug.wav"
  Write-Wav $file $all.ToArray()
  "Wrote $file ($([math]::Round($all.Length / $byteRate, 1))s). The render CLI uses it when no per-scene WAVs exist."
}
$synth.Dispose()
