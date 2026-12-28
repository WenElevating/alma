package acpsession

import (
	"reflect"
	"testing"

	"github.com/yetone/alma/server-go/ai/jsjson"
)

func decode(t *testing.T, s string) any {
	t.Helper()
	v, err := jsjson.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return v
}

func TestParseElicitationTwoQuestions(t *testing.T) {
	req := decode(t, `{"mode":"form","message":"Answer these","requestedSchema":{"type":"object","properties":{
		"question_1":{"type":"string","title":"Lang","description":"Which language?","oneOf":[
			{"const":"Go","title":"Go — fast builds"},
			{"const":"Rust","title":"Rust","_meta":{"_claude/askUserQuestionOption":{"description":"safe","preview":"fn main(){}"}}}]},
		"question_1_custom":{"type":"string","title":"Other"},
		"question_0":{"type":"array","title":"Tools","description":"Which tools?","items":{"anyOf":[{"const":"vim"},{"const":"emacs","title":"emacs — an OS"}]}}}}}`)
	p := ParseElicitation(req)
	if p == nil {
		t.Fatal("nil")
	}
	if !reflect.DeepEqual(p.FieldKeys, []string{"question_1", "question_0"}) || *p.CustomFieldKeys[0] != "question_1_custom" || p.CustomFieldKeys[1] != nil {
		t.Fatalf("%v %v", p.FieldKeys, p.CustomFieldKeys)
	}
	q0, q1 := p.Questions[0], p.Questions[1]
	if q0.Question != "Which language?" || q0.Header != "Lang" || q0.MultiSelect || !q0.AllowCustomAnswer {
		t.Fatalf("%+v", q0)
	}
	if !reflect.DeepEqual(q0.Options, []QuestionOption{{Label: "Go", Description: "fast builds"}, {Label: "Rust", Description: "safe", Preview: "fn main(){}"}}) {
		t.Fatalf("%+v", q0.Options)
	}
	if !q1.MultiSelect || !q1.AllowCustomAnswer || q1.Options[1].Description != "an OS" {
		t.Fatalf("%+v", q1)
	}
	content := ElicitationResponseContent(p, []QuestionAnswer{{Selected: []string{"Go"}, Custom: "  Zig "}, {Selected: []string{"vim", "", "emacs"}}})
	if got := jsjson.MarshalString(content); got != `{"question_1_custom":"Zig","question_0":["vim","emacs"]}` {
		t.Fatal(got)
	}
	content = ElicitationResponseContent(p, []QuestionAnswer{{Selected: []string{"Rust", "Go"}}})
	if got := jsjson.MarshalString(content); got != `{"question_1":"Rust"}` {
		t.Fatal(got)
	}
}

func TestParseElicitationSingleAndRejects(t *testing.T) {
	p := ParseElicitation(decode(t, `{"mode":"form","message":"Pick one","requestedSchema":{"properties":{"q":{"title":"H","description":"D","enum":["a","b"]}}}}`))
	if p == nil || p.Questions[0].Question != "Pick one" || p.Questions[0].AllowCustomAnswer || len(p.Questions[0].Options) != 2 {
		t.Fatalf("%+v", p)
	}
	for _, s := range []string{
		`{"mode":"url","url":"https://x"}`,
		`{"mode":"form","requestedSchema":{"properties":{"name":{"type":"string"}}}}`,
		`{"mode":"form"}`,
		`"x"`,
	} {
		if ParseElicitation(decode(t, s)) != nil {
			t.Fatal(s)
		}
	}
}

func TestParseElicitationCodexAsync(t *testing.T) {
	req := `{"mode":"form","message":"你希望谁收到用户写的问题？","requestedSchema":{"type":"object","properties":{
		"question_0":{"type":"string","title":"你希望谁收到用户写的问题？","description":"反馈去向","oneOf":[
			{"const":"paired","title":"配对的 Alma 桌面","description":"方便我自己集中排查"},
			{"const":"dev","title":"开发者统一收件","description":"能收到不同用户的反馈"},
			{"const":"None of the above","title":"None of the above","description":"Provide a different answer in the note field."}],
			"_meta":{"codex":{"isOther":true,"isSecret":false}}},
		"question_0_note":{"type":"string","title":"Additional answer or note","_meta":{"codex":{"questionId":"question_0","role":"user_note","isSecret":false}}}}},
		"_meta":{"codex":{"delivery":"async"}}}`
	p := ParseElicitation(decode(t, req))
	if p == nil || p.Source != "codex" || len(p.Questions) != 1 || len(p.FieldKeys) != 1 || p.FieldKeys[0] != "question_0" {
		t.Fatalf("%+v", p)
	}
	q := p.Questions[0]
	if q.Header != "反馈去向" || q.Question != "你希望谁收到用户写的问题？" || !q.AllowCustomAnswer || len(q.Options) != 2 {
		t.Fatalf("%+v", q)
	}
	if q.Options[0] != (QuestionOption{Label: "配对的 Alma 桌面", Description: "方便我自己集中排查"}) {
		t.Fatalf("%+v", q.Options[0])
	}
	if p.CustomFieldKeys[0] == nil || *p.CustomFieldKeys[0] != "question_0_note" {
		t.Fatalf("%v", p.CustomFieldKeys)
	}
	if got := jsjson.MarshalString(ElicitationResponseContent(p, []QuestionAnswer{{Selected: []string{"配对的 Alma 桌面"}}})); got != `{"question_0":"paired"}` {
		t.Fatal(got)
	}
	if got := jsjson.MarshalString(ElicitationResponseContent(p, []QuestionAnswer{{Custom: "只在本地分析"}})); got != `{"question_0_note":"只在本地分析"}` {
		t.Fatal(got)
	}
}

func TestParseElicitationCodexAsyncFreeTextAndMultiple(t *testing.T) {
	free := ParseElicitation(decode(t, `{"mode":"form","message":"项目目录是？","requestedSchema":{"properties":{
		"question_0":{"type":"string","title":"项目目录是？","description":"","_meta":{"codex":{"isOther":false,"isSecret":true}}}}},
		"_meta":{"codex":{"delivery":"async"}}}`))
	if free == nil || free.Questions[0].Question != "项目目录是？" || free.Questions[0].Header != "" || !free.Questions[0].AllowCustomAnswer || len(free.Questions[0].Options) != 0 {
		t.Fatalf("%+v", free)
	}
	if free.Questions[0].IsSecret == nil || !*free.Questions[0].IsSecret {
		t.Fatalf("%+v", free.Questions[0])
	}
	if got := jsjson.MarshalString(ElicitationResponseContent(free, []QuestionAnswer{{Custom: "D:/proj"}})); got != `{"question_0":"D:/proj"}` {
		t.Fatal(got)
	}
	multi := ParseElicitation(decode(t, `{"mode":"form","message":"第一个问题？ (+1 more)","requestedSchema":{"properties":{
		"question_0":{"type":"string","title":"第一个问题？","_meta":{"codex":{"isOther":false}}},
		"question_1":{"type":"string","title":"第二个问题？","oneOf":[{"const":"a","title":"选 A"}],"_meta":{"codex":{"isOther":false}}}}},
		"_meta":{"codex":{"delivery":"async"}}}`))
	if multi == nil || len(multi.Questions) != 2 || multi.Questions[0].Question != "第一个问题？" || multi.Questions[1].Question != "第二个问题？" {
		t.Fatalf("%+v", multi)
	}
}

func TestParsePermissionMetaClaude(t *testing.T) {
	p := ParsePermissionMeta(decode(t, `{"claudeCode":{"askUserQuestion":{"allowCustomAnswer":true,"questions":[
		{"question":"Q1?","header":"Same","multiSelect":true,"options":[{"label":"a","description":"A"}]},
		{"question":"Q1?","header":"Same","options":[{"label":"b"}]},
		{"question":"Q3?","header":"H3","options":[]}]}}}`))
	if p == nil || p.Source != "claude" || p.Kind != "permission" {
		t.Fatalf("%+v", p)
	}
	if !reflect.DeepEqual(p.AnswerKeys, []string{"0", "1", "Q3?"}) || !p.Questions[0].MultiSelect || !p.Questions[1].AllowCustomAnswer {
		t.Fatalf("%+v", p)
	}
	meta := PermissionOutcomeMeta(p, []QuestionAnswer{{Selected: []string{"a"}}, {}, {Custom: "mine"}})
	if got := jsjson.MarshalString(meta); got != `{"claudeCode":{"askUserQuestion":{"answers":{"0":["a"],"Q3?":"mine"}}}}` {
		t.Fatal(got)
	}
	if ParsePermissionMeta(decode(t, `{"claudeCode":{"askUserQuestion":{"questions":[{"question":"q","header":"h","options":[{"label":5}]}]}}}`)) != nil {
		t.Fatal("bad option accepted")
	}
}

func TestParsePermissionMetaCodex(t *testing.T) {
	p := ParsePermissionMeta(decode(t, `{"codex":{"requestUserInput":{"questions":[
		{"id":"tok","question":"Token?","header":"Auth","is_secret":true,"isOther":true},
		{"id":"env","question":"Env?","header":"Env","options":[{"label":"prod"},{"label":"dev"}]}]}}}`))
	if p == nil || p.Source != "codex" || !*p.Questions[0].IsSecret || !p.Questions[0].AllowCustomAnswer || p.Questions[1].MultiSelect {
		t.Fatalf("%+v", p)
	}
	if !reflect.DeepEqual(p.AnswerKeys, []string{"tok", "env"}) {
		t.Fatal(p.AnswerKeys)
	}
	meta := PermissionOutcomeMeta(p, []QuestionAnswer{{Custom: "s3cret"}, {Selected: []string{"dev"}}})
	if got := jsjson.MarshalString(meta); got != `{"codex":{"requestUserInput":{"answers":{"tok":{"answers":["s3cret"]},"env":{"answers":["dev"]}}}}}` {
		t.Fatal(got)
	}
	if ParsePermissionMeta(decode(t, `{"codex":{"requestUserInput":{"questions":[{"id":"x","question":"q","header":"h","options":null}]}}}`)) != nil {
		t.Fatal("null options accepted")
	}
	if ParsePermissionMeta(decode(t, `{"other":{}}`)) != nil || ParsePermissionMeta(nil) != nil {
		t.Fatal("non-question meta")
	}
}
