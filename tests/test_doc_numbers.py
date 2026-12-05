"""Fails when a number quoted in the docs no longer matches the engine (see scripts/gen_doc_numbers.py)."""
import importlib.util
import pathlib

ROOT = pathlib.Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("gen_doc_numbers", ROOT / "scripts/gen_doc_numbers.py")
gen = importlib.util.module_from_spec(spec)
spec.loader.exec_module(gen)


def test_docs_quote_current_engine_numbers():
    drift = gen.apply(gen.compute(), write=False)
    assert not drift, "Docs disagree with the engine; run python3 scripts/gen_doc_numbers.py\n" + "\n".join(drift)


def test_docs_have_marked_numbers():
    n = sum(len(gen.MARK.findall((ROOT / d).read_text(encoding="utf-8"))) for d in gen.DOCS)
    assert n >= 20, f"only {n} marked numbers found"
