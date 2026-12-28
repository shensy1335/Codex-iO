#include "c-api.h"
#include <stdint.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <sys/resource.h>
// A single input on stdin, a single transcription on stdout. No mic or files.
int main(int argc, char **argv) {
    struct rlimit core = {0,0};
    setrlimit(RLIMIT_CORE, &core);
    if (argc != 3 || strcmp(SherpaOnnxGetVersionStr(),"2.0.1")) return 2;
    static unsigned char bytes[641281];
    static float samples[320640];
    size_t n = fread(bytes,1,sizeof(bytes),stdin);
    if (ferror(stdin) || n == sizeof(bytes) || (n&1) || !n) return 3;
    int peak = 0;
    for(size_t i=0;i<n/2;i++) {
        int sample=(int16_t)(bytes[2*i] | (bytes[2*i+1]<<8));
        samples[i]=(float)sample/32768.0f;
        if(abs(sample)>peak)peak=abs(sample);
    }
    if (n<3200 || peak<48) return 0;
    SherpaOnnxOfflineRecognizerConfig cfg={0};
    cfg.feat_config.sample_rate=16000;
    cfg.feat_config.feature_dim=80;
    cfg.model_config.sense_voice.model=argv[1];
    cfg.model_config.sense_voice.use_itn=1;
    cfg.model_config.sense_voice.language="auto";
    cfg.model_config.tokens=argv[2];
    cfg.model_config.num_threads=3;
    cfg.model_config.provider="cpu";
    cfg.decoding_method="greedy_search";
    const SherpaOnnxOfflineRecognizer *rec=SherpaOnnxCreateOfflineRecognizer(&cfg);
    if(!rec)return 4;
    const SherpaOnnxOfflineStream *stream=SherpaOnnxCreateOfflineStream(rec);
    if(!stream)return 5;
    SherpaOnnxAcceptWaveformOffline(stream,16000,samples,(int32_t)n/2);
    SherpaOnnxDecodeOfflineStream(rec,stream);
    const SherpaOnnxOfflineRecognizerResult *res=SherpaOnnxGetOfflineStreamResult(stream);
    if(!res)return 6;
    if(res->text)fputs(res->text,stdout);
    SherpaOnnxDestroyOfflineRecognizerResult(res);
    SherpaOnnxDestroyOfflineStream(stream);
    SherpaOnnxDestroyOfflineRecognizer(rec);
    return 0;
}
