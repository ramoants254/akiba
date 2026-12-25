from fastapi import FastAPI
from pydantic import BaseModel, Field
from pathlib import Path
import os
import math
import joblib
import numpy as np

app = FastAPI(title="Akiba Fraud Scoring", version="1.0.0")

class Transfer(BaseModel):
    amount: int = Field(gt=0)
    account_age_days: int = 30
    transfers_last_hour: int = 0
    new_recipient: bool = False

MODEL_PATH = Path(os.getenv("MODEL_PATH",str(Path(__file__).resolve().parents[1] / "models" / "fraud_isolation_forest.joblib")))
model_bundle = joblib.load(MODEL_PATH) if MODEL_PATH.exists() else None

@app.get("/health")
def health(): return {"status":"ok","service":"fraud-ml"}

@app.post("/score")
def score(tx: Transfer):
    reasons=[]
    if model_bundle:
        features=np.array([[math.log1p(tx.amount),max(0,tx.account_age_days),max(0,tx.transfers_last_hour),int(tx.new_recipient)]],dtype=float)
        model=model_bundle["model"]
        raw=float(model.decision_function(features)[0])
        value=float(np.clip((model_bundle["threshold"]-raw)/max(model_bundle["scale"],0.001)+0.5,0.0,0.99))
        version=model_bundle.get("version","isolation-forest-v1")
        if tx.amount>=1_000_000: reasons.append("Transfer amount is above the baseline range")
        if tx.account_age_days<2: reasons.append("Account is less than two days old")
        if tx.transfers_last_hour>=8: reasons.append("High transfer activity in the last hour")
        if tx.new_recipient: reasons.append("Recipient has not received a transfer from this account before")
        if not reasons and value>=0.35: reasons.append("Feature combination is outside the trained baseline")
    else:
        value=0.02;version="rules-v1"
        if tx.amount>=5_000_000: value+=0.65;reasons.append("Transfer amount is unusually large")
        elif tx.amount>=1_000_000: value+=0.25;reasons.append("Transfer amount is above the usual range")
        if tx.account_age_days<2: value+=0.25;reasons.append("Account is less than two days old")
        if tx.transfers_last_hour>=8: value+=0.35;reasons.append("High transfer activity in the last hour")
        if tx.new_recipient: value+=0.08;reasons.append("Recipient has not received a transfer from this account before")
    value=min(value,0.99)
    risk="high" if value>=0.7 else "medium" if value>=0.35 else "low"
    return {"score":round(value,4),"risk":risk,"reasons":reasons,"model_version":version}
