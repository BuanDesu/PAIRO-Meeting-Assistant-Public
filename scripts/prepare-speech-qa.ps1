param([Parameter(Mandatory=$true)][string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$format = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
try {
    $clips = @(
        @('long-1','zh-CN','床前明月光，疑是地上霜。',100,-2),
        @('long-2','zh-CN','举头望明月，低头思故乡。',100,-2),
        @('long-3','zh-CN','请用两句话解释这首诗描写的场景，以及诗人为什么思念故乡。',100,-2),
        @('mix-1','zh-CN','请解释',100,0), @('mix-2','en-US','M C P',100,0),
        @('mix-3','zh-CN','怎样通过',100,0), @('mix-4','en-US','A P I',100,0),
        @('mix-5','zh-CN','把',100,0), @('mix-6','en-US','A I',100,0),
        @('mix-7','zh-CN','接入',100,0), @('mix-8','en-US','R A G',100,0),
        @('mix-9','zh-CN','系统。',100,0), @('quiet','zh-CN','可以。',37,0)
    )
    foreach ($clip in $clips) {
        $name,$culture,$sentence,$volume,$rate = $clip
        $voice = $synth.GetInstalledVoices() | Where-Object { $_.Enabled -and $_.VoiceInfo.Culture.Name -eq $culture } | Select-Object -First 1
        if (!$voice) { throw "Windows SAPI voice required: $culture" }
        $synth.SelectVoice($voice.VoiceInfo.Name)
        $synth.Volume = $volume
        $synth.Rate = $rate
        $synth.SetOutputToWaveFile((Join-Path $OutputDirectory "$name.wav"), $format)
        $synth.Speak($sentence)
        $synth.SetOutputToNull()
    }
} finally { $synth.Dispose() }
