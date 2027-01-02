# Podcast audio fixtures

The two AAC/M4A files are original synthetic speech, not recordings of an existing podcast. They contain "This is a podcast test. Audio is ready." repeated to 12 seconds. One contains a front-loaded moov atom; the other has the index at the end. This allows real container demux/remux tests without network calls.

Regenerate using FFmpeg with its flite filter:

```sh
ffmpeg -f lavfi -i "flite=text='This is a podcast test. Audio is ready.':voice=slt" -c:a pcm_s16le /tmp/podcast-test.wav
ffmpeg -stream_loop -1 -i /tmp/podcast-test.wav -t 12 -c:a aac -b:a 32k -movflags +faststart podcast-synthetic.m4a
ffmpeg -i podcast-synthetic.m4a -c:a copy podcast-synthetic-late.m4a
```

The background engine uses unmodified [Mediabunny](https://github.com/Vanilagy/mediabunny) 1.66.8 (MPL-2.0) to remux encoded packets. It does not copy PinePods source code.
