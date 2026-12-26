# Fine-tuning Whisper on corrected transcripts

A separate uv project for a Linux host with an NVIDIA GPU and driver 580 or newer. It
fine-tunes Whisper large-v3 on human corrections
([ADR 0012](../docs/adr/0012-correction-data-contract.md)). The steps other than training
run from the main checkout, and each command's `--help` describes its options.

Choose the test recordings before their correction starts; see
[the rules](../docs/web/data-and-database.md#correction-test-recordings-and-training-export).
The export runs on the web host with `BESEDY_INTERNAL_BASE_URL` and
`BESEDY_JOB_SERVICE_SECRET` set.

```bash
# 1. Export the corrected chunks
just catalog training-export --catalog-id <catalog id>

# 2. Train
cd training && uv sync
uv run train_whisper_lora.py --data <dataset dir> --out <run dir>
cd ..

# 3. Convert for faster-whisper
./backends/faster-whisper/convert_model.sh --model <run dir>/merged --output-dir ~/whisper_models/<name>-ct2

# 4. Score the production model and the new one on the test recordings
just catalog training-eval --data <dataset dir> --model large-v3
just catalog training-eval --data <dataset dir> --model ~/whisper_models/<name>-ct2 --label finetuned

# 5. Compare
just catalog training-eval --compare <dataset>/eval/large-v3/report.json <dataset>/eval/finetuned/report.json
```

- Choose the training parameters by the scores on the dev recordings, which the trainer
  sets aside, never by the test recordings.
- Judge the result by step 4. The trainer's own `--score-test` decodes differently from
  production and is only a quick look.
- The machine text and `large-v3` score slightly differently although the model is the
  same: the text was decoded from whole recordings, the evaluation from single chunks.
