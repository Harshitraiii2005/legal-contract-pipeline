package handlers

import (
	"math"
	"reflect"
	"testing"
)

func TestCreateRequestNormalize(t *testing.T) {
	r := createNegotiationReq{ContractID: "c1"}
	if err := r.normalize(); err != nil {
		t.Fatal(err)
	}
	if r.Rounds != 3 || r.CounterpartyStyle != "balanced" {
		t.Fatalf("defaults not applied: %+v", r)
	}
	for _, bad := range []createNegotiationReq{
		{},
		{ContractID: "c1", Rounds: 6},
		{ContractID: "c1", Rounds: -1},
		{ContractID: "c1", CounterpartyStyle: "hostile"},
	} {
		if err := bad.normalize(); err == nil {
			t.Errorf("expected error for %+v", bad)
		}
	}
}

func TestWeightDeltaIsReversible(t *testing.T) {
	cases := []struct {
		old, new string
		want     float64
	}{
		{"", "accept", 0.1},
		{"", "reject", -0.1},
		{"accept", "accept", 0},
		{"accept", "reject", -0.2}, // undo the accept, then apply the reject
		{"reject", "accept", 0.2},
	}
	for _, c := range cases {
		if got := weightDelta(c.old, c.new); math.Abs(got-c.want) > 1e-9 {
			t.Errorf("weightDelta(%q, %q) = %v, want %v", c.old, c.new, got, c.want)
		}
	}
}

func TestRuleIDsForClause(t *testing.T) {
	result := []byte(`{"clauses":[{"clause_id":3,"playbook_rule_ids":["a","b"]},{"clause_id":7,"playbook_rule_ids":[]}]}`)
	ids, ok := ruleIDsForClause(result, 3)
	if !ok || !reflect.DeepEqual(ids, []string{"a", "b"}) {
		t.Fatalf("got %v %v", ids, ok)
	}
	if ids, ok := ruleIDsForClause(result, 7); !ok || len(ids) != 0 {
		t.Fatalf("clause with no rules: %v %v", ids, ok)
	}
	if _, ok := ruleIDsForClause(result, 99); ok {
		t.Fatal("unknown clause should not be found")
	}
	if _, ok := ruleIDsForClause(nil, 3); ok {
		t.Fatal("missing result should not be found")
	}
}

func TestSSEDataFraming(t *testing.T) {
	if got := string(sseData([]byte(`{"type":"done"}`))); got != "data: {\"type\":\"done\"}\n\n" {
		t.Fatalf("got %q", got)
	}
	if got := string(sseData([]byte("a\nb"))); got != "data: a\ndata: b\n\n" {
		t.Fatalf("multi-line payload: %q", got)
	}
}
