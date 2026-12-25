"""Train a reproducible synthetic Isolation Forest baseline (no customer data)."""
from pathlib import Path
import joblib
import numpy as np
from sklearn.ensemble import IsolationForest

SEED=20261224
OUT=Path(__file__).resolve().parent/"models"/"fraud_isolation_forest.joblib"

def main():
    rng=np.random.default_rng(SEED)
    n=20000
    amount=np.clip(rng.lognormal(mean=10.8,sigma=1.0,size=n),100,800000).astype(float)
    age=rng.integers(2,3000,size=n).astype(float)
    velocity=rng.poisson(0.6,size=n).astype(float)
    new_recipient=rng.binomial(1,0.2,size=n).astype(float)
    normal=np.column_stack((np.log1p(amount),age,velocity,new_recipient))
    model=IsolationForest(n_estimators=250,contamination=0.01,random_state=SEED,n_jobs=-1)
    model.fit(normal)
    baseline=model.decision_function(normal)
    threshold=float(np.quantile(baseline,0.01))
    scale=float(max(np.quantile(baseline,0.99)-threshold,0.05))
    OUT.parent.mkdir(parents=True,exist_ok=True)
    joblib.dump({"model":model,"threshold":threshold,"scale":scale,"version":"synthetic-iforest-v1","seed":SEED},OUT)
    print(f"Saved synthetic baseline model to {OUT}")
    print("This model is for development only; replace it with a reviewed, representative training pipeline.")

if __name__=="__main__":main()
